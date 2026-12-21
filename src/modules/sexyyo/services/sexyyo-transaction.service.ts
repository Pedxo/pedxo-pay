import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { DataSource, In, MoreThan, Repository } from "typeorm";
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
  CreateBeneficiaryDto,
  SexyyoCheckoutDto,
  SexyyoDepositDto,
  SexyyoTransferDto,
  SexyyoWithdrawDto,
} from "../dto/sexyyo-transaction.dto";
import { SexyyoAuthService } from "./sexyyo-auth.service";
import { SexyyoMailService } from "./sexyyo-mail.service";
import { CheckoutSession, Merchant } from "../checkout.entities";
import { Beneficiary } from "../entities/beneficiary.entity";
import { WalletSettlementHold } from "../entities/settlement-hold.entity";

@Injectable()
export class SexyyoTransactionService {
  constructor(
    @InjectRepository(Account) private accountRepo: Repository<Account>,
    @InjectRepository(Transactions)
    private transactionRepo: Repository<Transactions>,
    private dataSource: DataSource,
    private authService: SexyyoAuthService,
    @Optional() private mailService?: SexyyoMailService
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

    const recipientQuery = this.extractRecipientIdentifier(
      dto.recipient_account_number
    );
    const targetAccountLookup = await this.findRecipientWallet(
      recipientQuery,
      dto.currency
    );

    if (!(await this.isUserTransferRecipient(targetAccountLookup))) {
      throw new NotFoundException("Recipient Pedxo wallet not found.");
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

      if (senderAccount.is_restricted) {
        throw new ForbiddenException(
          senderAccount.restriction_reason ||
            `Your ${dto.currency} wallet is currently restricted.`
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

      if (typeof queryRunner.manager.find === "function") {
        const activeHolds = await queryRunner.manager.find(WalletSettlementHold, {
          where: {
            user_id: userId,
            currency: dto.currency,
            released: false,
            release_at: MoreThan(new Date()),
          },
          order: { release_at: "ASC" },
        });
        if (Array.isArray(activeHolds) && activeHolds.length > 0) {
          const lockedBalance = this.roundMoney(
            activeHolds.reduce((sum, h) => sum + parseFloat(h.amount?.toString() || "0"), 0)
          );
          const transferableBalance = Math.max(
            0,
            this.roundMoney(currentBalance - lockedBalance)
          );
          if (dto.amount > transferableBalance) {
            const nextRelease = activeHolds[0]?.release_at
              ? new Date(activeHolds[0].release_at).toLocaleDateString("en-US", {
                  month: "short",
                  day: "numeric",
                  year: "numeric",
                })
              : "the next payout window";
            throw new BadRequestException(
              `${dto.currency} ${lockedBalance.toFixed(2)} of your wallet balance is locked from listing payouts until ${nextRelease}. Available to transfer now: ${dto.currency} ${transferableBalance.toFixed(2)}.`
            );
          }
        }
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

      this.sendTransferReceipts(
        userId,
        recipientAccount.user_id,
        senderAccount.account_name,
        recipientAccount.account_name,
        dto.amount,
        dto.currency,
        narration,
        paymentRef
      ).catch(() => {});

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

  private async sendTransferReceipts(
    senderUserId: number,
    recipientUserId: number | null | undefined,
    senderName: string,
    recipientName: string,
    amount: number,
    currency: string,
    narration: string,
    reference: string
  ): Promise<void> {
    if (!this.mailService) return;
    const userRepo = this.dataSource.getRepository(User);
    const [senderUser, recipientUser] = await Promise.all([
      userRepo.findOne({ where: { id: senderUserId } }).catch(() => null),
      recipientUserId
        ? userRepo.findOne({ where: { id: recipientUserId } }).catch(() => null)
        : Promise.resolve(null),
    ]);
    const amountFormatted = `${Number(amount).toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })} ${currency}`;
    const timestamp = new Date();

    await Promise.allSettled([
      senderUser?.email
        ? this.mailService.sendTransactionReceiptEmail({
            toEmail: senderUser.email,
            recipientName: senderName,
            direction: "SENT",
            title: narration || "Pedxo Wallet Transfer",
            itemDescription: narration || `Transfer to ${recipientName}`,
            amountFormatted,
            counterpartyLabel: "Recipient",
            counterpartyName: recipientName,
            reference,
            timestamp,
          })
        : Promise.resolve(),
      recipientUser?.email
        ? this.mailService.sendTransactionReceiptEmail({
            toEmail: recipientUser.email,
            recipientName: recipientName,
            direction: "RECEIVED",
            title: narration || "Pedxo Wallet Transfer",
            itemDescription: narration || `Transfer from ${senderName}`,
            amountFormatted,
            counterpartyLabel: "Sender",
            counterpartyName: senderName,
            reference,
            timestamp,
          })
        : Promise.resolve(),
    ]);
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

      const activeHolds = await queryRunner.manager.find(WalletSettlementHold, {
        where: {
          user_id: userId,
          currency: dto.currency,
          released: false,
          release_at: MoreThan(new Date()),
        },
        order: { release_at: "ASC" },
      });
      const lockedBalance = this.roundMoney(
        activeHolds.reduce((sum, h) => sum + parseFloat(h.amount?.toString() || "0"), 0)
      );
      const withdrawableBalance = Math.max(0, this.roundMoney(currentBalance - lockedBalance));
      if (dto.amount > withdrawableBalance) {
        const nextRelease = activeHolds[0]?.release_at
          ? new Date(activeHolds[0].release_at).toLocaleDateString("en-US", {
              month: "short",
              day: "numeric",
              year: "numeric",
            })
          : "the next payout window";
        throw new BadRequestException(
          `${dto.currency} ${lockedBalance.toFixed(2)} of your wallet balance is pending scheduled payout release on ${nextRelease}. Available to withdraw now: ${dto.currency} ${withdrawableBalance.toFixed(2)}.`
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

  private extractRecipientIdentifier(rawQuery: string): string {
    const trimmed = (rawQuery || "").trim();
    if (trimmed.toLowerCase().startsWith("pedxo://")) {
      try {
        const parsed = new URL(trimmed);
        const acc = parsed.searchParams.get("account") || parsed.searchParams.get("email");
        if (acc) return acc.trim();
      } catch {
        // Fall through to raw trimmed string
      }
    }
    if (trimmed.startsWith("{")) {
      try {
        const obj = JSON.parse(trimmed);
        const acc = obj?.account_number || obj?.account || obj?.email;
        if (typeof acc === "string" && acc.trim()) return acc.trim();
      } catch {
        // Fall through
      }
    }
    return trimmed;
  }

  private async findRecipientWallet(
    identifier: string,
    currency: Currency
  ): Promise<Account | null> {
    let account = await this.accountRepo.findOne({
      where: { account_number: identifier, currency, type: AccountTypes.SAVING },
    });

    if (!account) {
      const anyCurrencyAccount = await this.accountRepo.findOne({
        where: { account_number: identifier, type: AccountTypes.SAVING },
      });
      if (anyCurrencyAccount?.user_id) {
        account = await this.accountRepo.findOne({
          where: {
            user_id: anyCurrencyAccount.user_id,
            currency,
            type: AccountTypes.SAVING,
          },
        });
      }
    }

    if (!account) {
      const user = await this.dataSource.getRepository(User).findOne({
        where: { email: identifier.toLowerCase() },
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

    return account;
  }

  private async isUserTransferRecipient(account: Account | null) {
    return !!account?.user_id && !(await this.dataSource.getRepository(Merchant).existsBy({ owner_id: account.user_id }));
  }

  async lookupRecipient(query: string, currency: Currency) {
    const supportedCurrencies = Object.values(Currency);
    if (typeof query !== "string" || !query.trim() || !supportedCurrencies.includes(currency)) {
      throw new BadRequestException("A recipient and supported wallet currency are required.");
    }
    const trimmed = this.extractRecipientIdentifier(query);
    const account = await this.findRecipientWallet(trimmed, currency);

    if (!(await this.isUserTransferRecipient(account))) {
      throw new NotFoundException("Recipient Pedxo wallet not found.");
    }

    if (account.is_restricted) {
      throw new ForbiddenException("Recipient wallet is currently restricted.");
    }
    let ownerEmail: string | null = null;
    if (account.user_id) {
      const owner = await this.dataSource.getRepository(User).findOne({
        where: { id: account.user_id },
      });
      if (owner?.is_restricted) {
        throw new ForbiddenException("Recipient account is currently restricted.");
      }
      ownerEmail = owner?.email || null;
    }

    return {
      found: true,
      user_id: account.user_id,
      email: ownerEmail,
      account_number: account.account_number,
      account_name: account.account_name,
      currency: account.currency,
    };
  }

  async listBeneficiaries(userId: number, currency?: Currency) {
    const repo = this.dataSource.getRepository(Beneficiary);
    const where: any = { user_id: userId };
    if (currency) {
      where.currency = currency;
    }
    return repo.find({
      where,
      order: { created_at: "DESC", id: "DESC" },
    });
  }

  async saveBeneficiary(userId: number, dto: CreateBeneficiaryDto) {
    const resolved = await this.lookupRecipient(dto.recipient_query, dto.currency);
    if (resolved.user_id === userId) {
      throw new BadRequestException("You cannot save your own wallet as a beneficiary.");
    }

    const repo = this.dataSource.getRepository(Beneficiary);
    const existing = await repo.findOne({
      where: {
        user_id: userId,
        recipient_account_number: resolved.account_number,
        currency: resolved.currency,
      },
    });

    const nickname = dto.nickname?.trim() || null;
    if (existing) {
      if (nickname && nickname !== existing.nickname) {
        await repo.update(existing.id, { nickname });
        existing.nickname = nickname;
      }
      return existing;
    }

    return repo.save(
      repo.create({
        user_id: userId,
        recipient_user_id: resolved.user_id,
        recipient_account_number: resolved.account_number,
        recipient_name: resolved.account_name,
        recipient_email: resolved.email,
        currency: resolved.currency,
        nickname,
      })
    );
  }

  async deleteBeneficiary(userId: number, beneficiaryId: number) {
    const repo = this.dataSource.getRepository(Beneficiary);
    const existing = await repo.findOne({
      where: { id: beneficiaryId, user_id: userId },
    });
    if (!existing) {
      throw new NotFoundException("Beneficiary not found.");
    }
    await repo.delete({ id: beneficiaryId, user_id: userId });
    return { success: true, id: beneficiaryId };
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

  private categorizeTransaction(
    trx: Transactions,
    hasCheckoutSession: boolean
  ): "CHECKOUT" | "DEPOSIT" | "TRANSFER" | "PAYOUT" {
    const ref = (trx.payment_ref || "").toUpperCase();
    const text = `${trx.narration || ""} ${trx.description || ""}`.toLowerCase();

    if (hasCheckoutSession || ref.startsWith("CHK-") || text.includes("checkout")) {
      return "CHECKOUT";
    }
    if (
      ref.startsWith("TRF-") ||
      text.startsWith("transfer of") ||
      text.includes("transfer to ") ||
      text.includes("received transfer")
    ) {
      return "TRANSFER";
    }
    if (trx.type === TransactionTypes.DEPOSIT || ref.startsWith("DEP-") || Number(trx.amount) > 0) {
      return "DEPOSIT";
    }
    return "PAYOUT";
  }

  async getUserTransactionHistory(userId: number, limit = 50, offset = 0) {
    const userAccounts = await this.accountRepo.find({
      where: { user_id: userId, type: AccountTypes.SAVING },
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
      items: items.map((trx) => {
        const matchedSession = sessionMap.get(trx.ini_reference);
        const hasCheckoutSession =
          !!matchedSession && matchedSession.payment_reference === trx.payment_ref;
        const numericAmount = parseFloat(trx.amount?.toString() || "0");
        return {
          checkout: hasCheckoutSession
            ? {
                session_id: trx.ini_reference,
                merchant_slug: matchedSession.merchant_slug,
                merchant_order_id: matchedSession.merchant_order_id,
              }
            : undefined,
          id: trx.id,
          account_number: trx.account_number,
          payment_ref: trx.payment_ref,
          amount: numericAmount,
          direction: numericAmount >= 0 ? "CREDIT" : "DEBIT",
          category: this.categorizeTransaction(trx, hasCheckoutSession),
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
        };
      }),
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
