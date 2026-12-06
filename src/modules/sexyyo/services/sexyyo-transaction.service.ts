import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { DataSource, In, Repository } from "typeorm";
import { Account } from "src/modules/account/entities/account.entity";
import { Transactions } from "src/modules/transactions/entities/transaction.entity";
import {
  AccountTypes,
  Currency,
} from "src/modules/account/dto/account.dto";
import {
  TransactionStatus,
  TransactionTypes,
} from "src/modules/transactions/transactionEnum/transaction.enum";
import { User } from "src/modules/account/entities/user.entity";
import {
  SexyyoCheckoutDto,
  SexyyoDepositDto,
  SexyyoTransferDto,
  SexyyoWithdrawDto,
} from "../dto/sexyyo-transaction.dto";
import { SexyyoAuthService } from "./sexyyo-auth.service";
import { CheckoutSession, Merchant } from "../checkout.entities";
import { WALLET_CURRENCIES } from "../utils/wallet-currencies";

@Injectable()
export class SexyyoTransactionService {
  constructor(
    @InjectRepository(Account) private accountRepo: Repository<Account>,
    @InjectRepository(Transactions)
    private transactionRepo: Repository<Transactions>,
    private dataSource: DataSource,
    private authService: SexyyoAuthService
  ) {}

  private roundMoney(n: number): number {
    return Math.round(n * 100) / 100;
  }

  private async getOrCreatePoolAccount(currency: Currency): Promise<Account> {
    let poolAccount = await this.accountRepo.findOne({
      where: { currency, type: AccountTypes.POOL },
    });

    if (!poolAccount) {
      const [lastPool] = await this.accountRepo.find({
        where: { type: AccountTypes.POOL },
        order: { id: "DESC" },
        take: 1,
      });
      const startNum = parseInt(lastPool?.account_number || "2000000000") + 1;
      poolAccount = this.accountRepo.create({
        account_name: `Pedxo ${currency} Settlement Pool`,
        account_number: startNum.toString(),
        currency,
        type: AccountTypes.POOL,
        balance: 100000000,
      });
      poolAccount = await this.accountRepo.save(poolAccount);
    }
    return poolAccount;
  }

  async checkout(userId: number, dto: SexyyoCheckoutDto) {
    if (!dto.pin) {
      throw new BadRequestException("Transaction PIN is required.");
    }
    const pinValid = await this.authService.verifyPin(userId, dto.pin);
    if (!pinValid) {
      throw new BadRequestException("Invalid transaction PIN.");
    }

    const ensuredPool = await this.getOrCreatePoolAccount(dto.currency);
    const paymentRef = this.generateRef("CHK");
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const userAccount = await queryRunner.manager.findOne(Account, {
        where: {
          user_id: userId,
          currency: dto.currency,
          type: AccountTypes.SAVING,
        },
        lock: { mode: "pessimistic_write" },
      });

      if (!userAccount) {
        throw new BadRequestException(
          `Wallet for currency ${dto.currency} not found on your profile.`
        );
      }
      if (userAccount.is_restricted) {
        throw new ForbiddenException(
          userAccount.restriction_reason ||
            `Your ${dto.currency} wallet is currently restricted.`
        );
      }

      const currentBalance = parseFloat(userAccount.balance?.toString() || "0");
      if (currentBalance < dto.amount) {
        throw new BadRequestException({
          statusCode: 400,
          error: "INSUFFICIENT_FUNDS",
          message: `Insufficient balance in your ${dto.currency} wallet. Current balance: ${currentBalance.toFixed(
            2
          )} ${dto.currency}. Required: ${dto.amount.toFixed(2)} ${dto.currency}.`,
          currentBalance,
          requiredAmount: dto.amount,
          currency: dto.currency,
        });
      }

      const poolAccount = await queryRunner.manager.findOne(Account, {
        where: { id: ensuredPool.id },
        lock: { mode: "pessimistic_write" },
      });

      const userOpeningBalance = currentBalance;
      const userClosingBalance = this.roundMoney(userOpeningBalance - Math.abs(dto.amount));
      userAccount.balance = userClosingBalance;
      await queryRunner.manager.save(Account, userAccount);

      const poolOpeningBalance = parseFloat(
        poolAccount.balance?.toString() || "0"
      );
      const poolClosingBalance = this.roundMoney(poolOpeningBalance + Math.abs(dto.amount));
      poolAccount.balance = poolClosingBalance;
      await queryRunner.manager.save(Account, poolAccount);

      const narration =
        dto.narration || `Marketplace checkout for order #${dto.order_id}`;

      // User Debit Record
      const userDebitTrx = queryRunner.manager.create(Transactions, {
        account_number: userAccount.account_number,
        type: TransactionTypes.PAYOUT,
        status: TransactionStatus.SUCCESSFUL,
        opening_balance: userOpeningBalance,
        amount: -Math.abs(dto.amount),
        closing_balance: userClosingBalance,
        payment_ref: paymentRef,
        initiator_name: userAccount.account_name,
        initiator_accountNumber: userAccount.account_number,
        recipient_name: poolAccount.account_name,
        recipient_accountNumber: poolAccount.account_number,
        narration,
        description: `Debited ${dto.currency} ${dto.amount} for checkout`,
        ini_reference: dto.order_id,
      });

      // Pool Credit Record
      const poolCreditTrx = queryRunner.manager.create(Transactions, {
        account_number: poolAccount.account_number,
        type: TransactionTypes.DEPOSIT,
        status: TransactionStatus.SUCCESSFUL,
        opening_balance: poolOpeningBalance,
        amount: Math.abs(dto.amount),
        closing_balance: poolClosingBalance,
        payment_ref: paymentRef,
        initiator_name: userAccount.account_name,
        initiator_accountNumber: userAccount.account_number,
        recipient_name: poolAccount.account_name,
        recipient_accountNumber: poolAccount.account_number,
        narration: `Received payment for order #${dto.order_id}`,
        description: `Credited ${dto.currency} ${dto.amount} from checkout`,
        ini_reference: dto.order_id,
      });

      await queryRunner.manager.save(Transactions, [
        userDebitTrx,
        poolCreditTrx,
      ]);

      await queryRunner.commitTransaction();

      return {
        success: true,
        message: "Payment successfully processed.",
        reference: paymentRef,
        order_id: dto.order_id,
        amount: dto.amount,
        currency: dto.currency,
        new_balance: userClosingBalance,
      };
    } catch (err) {
      await queryRunner.rollbackTransaction();
      if (err instanceof BadRequestException || err instanceof NotFoundException || err instanceof ForbiddenException) {
        throw err;
      }
      throw new BadRequestException(
        `Checkout payment failed: ${err.message || "Unknown error"}`
      );
    } finally {
      await queryRunner.release();
    }
  }

  async transfer(userId: number, dto: SexyyoTransferDto) {
    if (!dto.pin) {
      throw new BadRequestException("Transaction PIN is required.");
    }
    const pinValid = await this.authService.verifyPin(userId, dto.pin);
    if (!pinValid) {
      throw new BadRequestException("Invalid transaction PIN.");
    }

    const recipientQuery = dto.recipient_account_number.trim();
    let targetAccountLookup = await this.accountRepo.findOne({
      where: {
        account_number: recipientQuery,
        currency: dto.currency,
        type: AccountTypes.SAVING,
      },
    });

    if (!targetAccountLookup) {
      const user = await this.dataSource.getRepository(User).findOne({
        where: { email: recipientQuery.toLowerCase() },
      });
      if (user) {
        targetAccountLookup = await this.accountRepo.findOne({
          where: {
            user_id: user.id,
            currency: dto.currency,
            type: AccountTypes.SAVING,
          },
        });
      }
    }

    if (!(await this.isUserTransferRecipient(targetAccountLookup))) {
      throw new NotFoundException("Recipient wallet not found.");
    }

    const paymentRef = this.generateRef("TRF");
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const senderAccount = await queryRunner.manager.findOne(Account, {
        where: {
          user_id: userId,
          currency: dto.currency,
          type: AccountTypes.SAVING,
        },
        lock: { mode: "pessimistic_write" },
      });

      if (!senderAccount) {
        throw new BadRequestException(
          `Wallet for currency ${dto.currency} not found on your profile.`
        );
      }

      if (targetAccountLookup.id === senderAccount.id) {
        throw new BadRequestException("Cannot transfer to the same wallet.");
      }

      const recipientAccount = await queryRunner.manager.findOne(Account, {
        where: { id: targetAccountLookup.id },
        lock: { mode: "pessimistic_write" },
      });

      if (recipientAccount.is_restricted) {
        throw new ForbiddenException(
          recipientAccount.restriction_reason ||
            `Recipient ${dto.currency} wallet is currently restricted.`
        );
      }
      if (recipientAccount.user_id) {
        const recipientUser = await queryRunner.manager.findOne(User, {
          where: { id: recipientAccount.user_id },
        });
        if (recipientUser?.is_restricted) {
          throw new ForbiddenException("Recipient account is currently restricted.");
        }
      }

      const currentBalance = parseFloat(senderAccount.balance?.toString() || "0");
      if (currentBalance < dto.amount) {
        throw new BadRequestException(
          `Insufficient balance in your ${dto.currency} wallet. Current: ${currentBalance.toFixed(2)}, required: ${dto.amount.toFixed(2)}.`
        );
      }

      const senderOpening = currentBalance;
      const senderClosing = this.roundMoney(senderOpening - Math.abs(dto.amount));
      senderAccount.balance = senderClosing;
      await queryRunner.manager.save(Account, senderAccount);

      const recipientOpening = parseFloat(
        recipientAccount.balance?.toString() || "0"
      );
      const recipientClosing = this.roundMoney(recipientOpening + Math.abs(dto.amount));
      recipientAccount.balance = recipientClosing;
      await queryRunner.manager.save(Account, recipientAccount);

      const narration = dto.narration || `Transfer to ${recipientAccount.account_name}`;

      // Sender Debit
      const senderDebit = queryRunner.manager.create(Transactions, {
        account_number: senderAccount.account_number,
        type: TransactionTypes.PAYOUT,
        status: TransactionStatus.SUCCESSFUL,
        opening_balance: senderOpening,
        amount: -Math.abs(dto.amount),
        closing_balance: senderClosing,
        payment_ref: paymentRef,
        initiator_name: senderAccount.account_name,
        initiator_accountNumber: senderAccount.account_number,
        recipient_name: recipientAccount.account_name,
        recipient_accountNumber: recipientAccount.account_number,
        narration,
        description: `Transfer of ${dto.currency} ${dto.amount} to ${recipientAccount.account_name}`,
        ini_reference: paymentRef,
      });

      // Recipient Credit
      const recipientCredit = queryRunner.manager.create(Transactions, {
        account_number: recipientAccount.account_number,
        type: TransactionTypes.DEPOSIT,
        status: TransactionStatus.SUCCESSFUL,
        opening_balance: recipientOpening,
        amount: Math.abs(dto.amount),
        closing_balance: recipientClosing,
        payment_ref: paymentRef,
        initiator_name: senderAccount.account_name,
        initiator_accountNumber: senderAccount.account_number,
        recipient_name: recipientAccount.account_name,
        recipient_accountNumber: recipientAccount.account_number,
        narration: `Received transfer from ${senderAccount.account_name}`,
        description: `Received ${dto.currency} ${dto.amount} from ${senderAccount.account_name}`,
        ini_reference: paymentRef,
      });

      await queryRunner.manager.save(Transactions, [senderDebit, recipientCredit]);
      await queryRunner.commitTransaction();

      return {
        success: true,
        message: "Transfer completed successfully.",
        reference: paymentRef,
        amount: dto.amount,
        currency: dto.currency,
        recipient_name: recipientAccount.account_name,
        recipient_account: recipientAccount.account_number,
        new_balance: senderClosing,
      };
    } catch (err) {
      await queryRunner.rollbackTransaction();
      if (err instanceof BadRequestException || err instanceof NotFoundException || err instanceof ForbiddenException) {
        throw err;
      }
      throw new BadRequestException(`Transfer failed: ${err.message}`);
    } finally {
      await queryRunner.release();
    }
  }

  async withdraw(userId: number, dto: SexyyoWithdrawDto) {
    if (!dto.pin) {
      throw new BadRequestException("Transaction PIN is required.");
    }
    const pinValid = await this.authService.verifyPin(userId, dto.pin);
    if (!pinValid) {
      throw new BadRequestException("Invalid transaction PIN.");
    }

    const ensuredPool = await this.getOrCreatePoolAccount(dto.currency);
    const paymentRef = this.generateRef("WTH");
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const userAccount = await queryRunner.manager.findOne(Account, {
        where: {
          user_id: userId,
          currency: dto.currency,
          type: AccountTypes.SAVING,
        },
        lock: { mode: "pessimistic_write" },
      });

      if (!userAccount) {
        throw new BadRequestException(
          `Wallet for currency ${dto.currency} not found on your profile.`
        );
      }
      if (userAccount.is_restricted) {
        throw new ForbiddenException(
          userAccount.restriction_reason ||
            `Your ${dto.currency} wallet is currently restricted.`
        );
      }

      const currentBalance = parseFloat(userAccount.balance?.toString() || "0");
      if (currentBalance < dto.amount) {
        throw new BadRequestException(
          `Insufficient balance in your ${dto.currency} wallet. Current: ${currentBalance.toFixed(2)}, required: ${dto.amount.toFixed(2)}.`
        );
      }

      const poolAccount = await queryRunner.manager.findOne(Account, {
        where: { id: ensuredPool.id },
        lock: { mode: "pessimistic_write" },
      });

      const userOpening = currentBalance;
      const userClosing = this.roundMoney(userOpening - Math.abs(dto.amount));
      userAccount.balance = userClosing;
      await queryRunner.manager.save(Account, userAccount);

      const poolOpening = parseFloat(poolAccount.balance?.toString() || "0");
      const poolClosing = this.roundMoney(poolOpening + Math.abs(dto.amount));
      poolAccount.balance = poolClosing;
      await queryRunner.manager.save(Account, poolAccount);

      const destinationInfo =
        dto.destination_type === "crypto"
          ? `${dto.crypto_network || "Crypto"} address: ${dto.destination_account}`
          : `${dto.bank_name || "Bank"} (${dto.destination_account})`;

      const narration = dto.narration || `Withdrawal payout to ${destinationInfo}`;

      const userDebitTrx = queryRunner.manager.create(Transactions, {
        account_number: userAccount.account_number,
        type: TransactionTypes.PAYOUT,
        status: TransactionStatus.SUCCESSFUL,
        opening_balance: userOpening,
        amount: -Math.abs(dto.amount),
        closing_balance: userClosing,
        payment_ref: paymentRef,
        initiator_name: userAccount.account_name,
        initiator_accountNumber: userAccount.account_number,
        recipient_name: destinationInfo,
        recipient_accountNumber: dto.destination_account,
        narration,
        description: `Payout of ${dto.currency} ${dto.amount} to ${destinationInfo}`,
        ini_reference: paymentRef,
      });

      await queryRunner.manager.save(Transactions, userDebitTrx);
      await queryRunner.commitTransaction();

      return {
        success: true,
        message: "Withdrawal submitted successfully and is processing.",
        reference: paymentRef,
        amount: dto.amount,
        currency: dto.currency,
        destination_type: dto.destination_type,
        destination: destinationInfo,
        new_balance: userClosing,
        estimated_arrival: "5-15 minutes",
      };
    } catch (err) {
      await queryRunner.rollbackTransaction();
      if (err instanceof BadRequestException || err instanceof NotFoundException || err instanceof ForbiddenException) {
        throw err;
      }
      throw new BadRequestException(`Withdrawal failed: ${err.message}`);
    } finally {
      await queryRunner.release();
    }
  }

  private async isUserTransferRecipient(account: Account | null) {
    return !!account?.user_id && !(await this.dataSource.getRepository(Merchant).existsBy({ owner_id: account.user_id }));
  }

  async lookupRecipient(query: string, currency: Currency) {
    if (typeof query !== "string" || !query.trim() || !WALLET_CURRENCIES.includes(currency)) {
      throw new BadRequestException("A recipient and supported wallet currency are required.");
    }
    const trimmed = query.trim();
    let account = await this.accountRepo.findOne({
      where: { account_number: trimmed, currency, type: AccountTypes.SAVING },
    });

    if (!account) {
      const user = await this.dataSource.getRepository(User).findOne({
        where: { email: trimmed.toLowerCase() },
      });
      if (user) {
        account = await this.accountRepo.findOne({
          where: {
            user_id: user.id,
            currency,
            type: AccountTypes.SAVING,
          },
        });
      }
    }

    if (!(await this.isUserTransferRecipient(account))) {
      throw new NotFoundException("Recipient wallet not found.");
    }

    if (account.is_restricted) {
      throw new ForbiddenException("Recipient wallet is currently restricted.");
    }
    if (account.user_id) {
      const owner = await this.dataSource.getRepository(User).findOne({
        where: { id: account.user_id },
      });
      if (owner?.is_restricted) {
        throw new ForbiddenException("Recipient account is currently restricted.");
      }
    }

    return {
      found: true,
      account_number: account.account_number,
      account_name: account.account_name,
      currency: account.currency,
    };
  }

  async depositTopUp(dto: SexyyoDepositDto) {
    const ensuredPool = await this.getOrCreatePoolAccount(dto.currency);
    const paymentRef = dto.reference || this.generateRef("DEP");
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const userAccount = await queryRunner.manager.findOne(Account, {
        where: { account_number: dto.account_number, currency: dto.currency },
        lock: { mode: "pessimistic_write" },
      });

      if (!userAccount) {
        throw new NotFoundException(
          `Account ${dto.account_number} not found for currency ${dto.currency}.`
        );
      }

      if (userAccount.is_restricted) {
        throw new ForbiddenException(
          userAccount.restriction_reason ||
            `Account ${dto.account_number} (${dto.currency}) is restricted and cannot receive deposits.`
        );
      }
      if (userAccount.user_id) {
        const owner = await queryRunner.manager.findOne(User, {
          where: { id: userAccount.user_id },
        });
        if (owner?.is_restricted) {
          throw new ForbiddenException(
            owner.restriction_reason ||
              "User account is restricted and cannot receive deposits."
          );
        }
      }

      const poolAccount = await queryRunner.manager.findOne(Account, {
        where: { id: ensuredPool.id },
        lock: { mode: "pessimistic_write" },
      });

      const userOpening = parseFloat(userAccount.balance?.toString() || "0");
      const userClosing = this.roundMoney(userOpening + Math.abs(dto.amount));
      userAccount.balance = userClosing;
      await queryRunner.manager.save(Account, userAccount);

      const poolOpening = parseFloat(poolAccount.balance?.toString() || "0");
      const poolClosing = this.roundMoney(poolOpening - Math.abs(dto.amount));
      poolAccount.balance = poolClosing;
      await queryRunner.manager.save(Account, poolAccount);

      const narration =
        dto.narration ||
        `Wallet top-up deposit of ${dto.currency} ${dto.amount}`;

      // User Credit
      const userCredit = queryRunner.manager.create(Transactions, {
        account_number: userAccount.account_number,
        type: TransactionTypes.DEPOSIT,
        status: TransactionStatus.SUCCESSFUL,
        opening_balance: userOpening,
        amount: Math.abs(dto.amount),
        closing_balance: userClosing,
        payment_ref: paymentRef,
        initiator_name: poolAccount.account_name,
        initiator_accountNumber: poolAccount.account_number,
        recipient_name: userAccount.account_name,
        recipient_accountNumber: userAccount.account_number,
        narration,
        description: `Deposit credited to ${userAccount.account_number}`,
        ini_reference: paymentRef,
      });

      // Pool Debit
      const poolDebit = queryRunner.manager.create(Transactions, {
        account_number: poolAccount.account_number,
        type: TransactionTypes.PAYOUT,
        status: TransactionStatus.SUCCESSFUL,
        opening_balance: poolOpening,
        amount: -Math.abs(dto.amount),
        closing_balance: poolClosing,
        payment_ref: paymentRef,
        initiator_name: poolAccount.account_name,
        initiator_accountNumber: poolAccount.account_number,
        recipient_name: userAccount.account_name,
        recipient_accountNumber: userAccount.account_number,
        narration,
        description: `Deposit float debited to fund ${userAccount.account_number}`,
        ini_reference: paymentRef,
      });

      await queryRunner.manager.save(Transactions, [userCredit, poolDebit]);
      await queryRunner.commitTransaction();

      return {
        success: true,
        message: "Wallet topped up successfully.",
        account_number: userAccount.account_number,
        currency: dto.currency,
        amount: dto.amount,
        balance: userClosing,
        reference: paymentRef,
      };
    } catch (err) {
      await queryRunner.rollbackTransaction();
      if (err instanceof BadRequestException || err instanceof NotFoundException || err instanceof ForbiddenException) {
        throw err;
      }
      throw new BadRequestException(`Top-up failed: ${err.message}`);
    } finally {
      await queryRunner.release();
    }
  }

  async getUserTransactionHistory(userId: number, limit = 20, offset = 0) {
    const userAccounts = await this.accountRepo.find({
      where: { user_id: userId, type: AccountTypes.SAVING, currency: In(WALLET_CURRENCIES) },
      select: ["account_number", "currency"],
    });

    if (!userAccounts.length) {
      return { items: [], total: 0 };
    }

    const accountCurrencyMap = new Map<string, string>(
      userAccounts.map((a) => [a.account_number, a.currency])
    );
    const accountNumbers = userAccounts.map((a) => a.account_number);

    const [items, total] = await this.transactionRepo.findAndCount({
      where: { account_number: In(accountNumbers) },
      order: { id: "DESC" },
      take: limit,
      skip: offset,
    });

    const sessionIds = [...new Set(items.map((entry) => entry.ini_reference).filter((id) => typeof id === "string" && /^[\da-f-]{36}$/i.test(id)))];
    const sessions = sessionIds.length ? await this.dataSource.getRepository(CheckoutSession).findBy({ id: In(sessionIds) }) : [];
    const sessionMap = new Map(sessions.map((session) => [session.id, session]));

    return {
      items: items.map((trx) => ({
        checkout: sessionMap.get(trx.ini_reference)?.payment_reference === trx.payment_ref && sessionMap.has(trx.ini_reference) ? {
          session_id: trx.ini_reference,
          merchant_slug: sessionMap.get(trx.ini_reference).merchant_slug,
          merchant_order_id: sessionMap.get(trx.ini_reference).merchant_order_id,
        } : undefined,
        id: trx.id,
        payment_ref: trx.payment_ref,
        amount: parseFloat(trx.amount?.toString() || "0"),
        currency: accountCurrencyMap.get(trx.account_number) || "USD",
        opening_balance: parseFloat(trx.opening_balance?.toString() || "0"),
        closing_balance: parseFloat(trx.closing_balance?.toString() || "0"),
        type: trx.type,
        status: trx.status,
        narration: trx.narration,
        description: trx.description,
        initiator_name: trx.initiator_name,
        recipient_name: trx.recipient_name,
        created_at: trx.created_at,
      })),
      total,
      limit,
      offset,
    };
  }

  private generateRef(prefix = "TRX"): string {
    const timestamp = Date.now();
    const rand = Math.random().toString(36).substring(2, 7).toUpperCase();
    return `${prefix}-${timestamp}-${rand}`;
  }
}
