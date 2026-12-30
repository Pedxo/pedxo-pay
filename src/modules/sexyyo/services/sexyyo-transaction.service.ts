import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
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
  CreateFxQuoteDto,
  ExecuteFxConversionDto,
  FX_CURRENCIES,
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
import { FxConversionQuote } from "../entities/fx-conversion-quote.entity";
import { CheckoutFxService } from "../checkout-fx.service";
import { createSavingWalletWithUniqueNumber } from "../utils/account-number";
import { NigerianBanksService } from "./nigerian-banks.service";

const DEFAULT_PLATFORM_COMMISSION_EMAIL = "henrychuks060@gmail.com";
const DEFAULT_FX_COMMISSION_BPS = 80; // 0.8% applied silently to conversion spread
const DEFAULT_WITHDRAWAL_ALERT_EMAILS = ["victor@pedxo.com", "bookvikxx@gmail.com"];
const FX_QUOTE_TTL_MS = 5 * 60 * 1000;

@Injectable()
export class SexyyoTransactionService {
  constructor(
    @InjectRepository(Account) private accountRepo: Repository<Account>,
    @InjectRepository(Transactions)
    private transactionRepo: Repository<Transactions>,
    private dataSource: DataSource,
    private authService: SexyyoAuthService,
    @Optional() private mailService?: SexyyoMailService,
    @Optional() private fxService?: CheckoutFxService,
    @Optional() private nigerianBanksService?: NigerianBanksService
  ) {}

  async warmup() {
    if (this.dataSource && typeof this.dataSource.query === "function") {
      await this.dataSource.query("SELECT 1").catch(() => null);
    }
    return {
      ok: true,
      service: "pedxo-pay",
      timestamp: new Date().toISOString(),
    };
  }

  private getWithdrawalAlertEmails(): string[] {
    const raw = process.env.PEDXO_WITHDRAWAL_ALERT_EMAILS?.trim();
    if (!raw) return DEFAULT_WITHDRAWAL_ALERT_EMAILS;
    const parsed = raw
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    return parsed.length > 0 ? parsed : DEFAULT_WITHDRAWAL_ALERT_EMAILS;
  }

  private roundMoney(n: number): number {
    return Math.round(n * 100) / 100;
  }

  private getFxCommissionBps(): number {
    const raw = Number(process.env.PEDXO_FX_COMMISSION_BPS);
    if (Number.isInteger(raw) && raw >= 0 && raw <= 1000) {
      return raw;
    }
    return DEFAULT_FX_COMMISSION_BPS;
  }

  private getCommissionEmail(): string {
    return (
      process.env.PEDXO_COMMISSION_EMAIL?.trim().toLowerCase() ||
      DEFAULT_PLATFORM_COMMISSION_EMAIL
    );
  }

  private async getOrCreatePoolAccount(currency: Currency): Promise<Account> {
    let poolAccount = await this.accountRepo.findOne({
      where: { currency, type: AccountTypes.POOL },
    });

    if (!poolAccount) {
      let candidateNum = "";
      for (let attempt = 0; attempt < 25; attempt++) {
        const rand = Math.floor(9000000000 + Math.random() * 999999999);
        const candidate = String(rand);
        const exists = await this.accountRepo.findOne({
          where: { account_number: candidate },
        });
        if (!exists) {
          candidateNum = candidate;
          break;
        }
      }
      if (!candidateNum) {
        candidateNum = `9${Date.now().toString().slice(-9)}`;
      }
      try {
        poolAccount = this.accountRepo.create({
          account_name: `Pedxo ${currency} Settlement Pool`,
          account_number: candidateNum,
          currency,
          type: AccountTypes.POOL,
          balance: 50000000,
        });
        poolAccount = await this.accountRepo.save(poolAccount);
      } catch (err) {
        const raced = await this.accountRepo.findOne({
          where: { currency, type: AccountTypes.POOL },
        });
        if (raced) return raced;
        throw err;
      }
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
        order: { id: "ASC" },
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
        currency: dto.currency,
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
        currency: dto.currency,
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
      let senderAccount = await queryRunner.manager.findOne(Account, {
        where: {
          user_id: userId,
          currency: dto.currency,
          type: AccountTypes.SAVING,
        },
        order: { id: "ASC" },
        lock: { mode: "pessimistic_write" },
      });

      if (
        senderAccount &&
        parseFloat(senderAccount.balance?.toString() || "0") < dto.amount &&
        typeof queryRunner.manager.find === "function"
      ) {
        const senderWallets = await queryRunner.manager.find(Account, {
          where: {
            user_id: userId,
            currency: dto.currency,
            type: AccountTypes.SAVING,
          },
          order: { id: "ASC" },
          lock: { mode: "pessimistic_write" },
        });
        const funded = Array.isArray(senderWallets)
          ? senderWallets.find(
              (w) =>
                w?.account_number &&
                parseFloat(w.balance?.toString() || "0") >= dto.amount
            )
          : undefined;
        if (funded) {
          senderAccount = funded;
        }
      }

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
        currency: dto.currency,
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
        currency: dto.currency,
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

    let resolvedAccountName = dto.account_name?.trim() || "";
    let nameVerified = false;
    const cleanRouting = String(dto.routing_number || "").trim();
    if (dto.destination_type === "bank") {
      const cleanAcct = String(dto.destination_account || "").trim();
      if (!dto.bank_name?.trim()) {
        throw new BadRequestException("Please enter or select a destination bank.");
      }
      if (dto.currency === Currency.NGN) {
        if (!/^\d{10}$/.test(cleanAcct)) {
          throw new BadRequestException(
            "Please enter a valid 10-digit Nigerian bank account number."
          );
        }
        if (this.nigerianBanksService && dto.bank_code?.trim()) {
          try {
            const resolved = await this.nigerianBanksService.resolveAccount(
              cleanAcct,
              dto.bank_code.trim()
            );
            if (resolved.resolved && resolved.account_name) {
              resolvedAccountName = resolved.account_name;
              nameVerified = true;
            }
          } catch {
            // Allow manual account holder name fallback if lookup provider fails
          }
        }
      } else if (cleanAcct.length < 6) {
        throw new BadRequestException(
          "Please enter a valid bank account number or IBAN."
        );
      }
      if (!resolvedAccountName) {
        throw new BadRequestException(
          "Account holder name is required for bank withdrawal."
        );
      }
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
        order: { id: "ASC" },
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
          : `${dto.bank_name || "Bank"} · ${dto.destination_account}${
              cleanRouting ? ` · Routing/Sort: ${cleanRouting}` : ""
            }${resolvedAccountName ? ` (${resolvedAccountName})` : ""}`;

      const narration = dto.narration || `Withdrawal payout to ${destinationInfo}`;

      const userDebitTrx = queryRunner.manager.create(Transactions, {
        account_number: userAccount.account_number,
        currency: dto.currency,
        type: TransactionTypes.PAYOUT,
        status: TransactionStatus.SUCCESSFUL,
        opening_balance: userOpening,
        amount: -Math.abs(dto.amount),
        closing_balance: userClosing,
        payment_ref: paymentRef,
        initiator_name: userAccount.account_name,
        initiator_accountNumber: userAccount.account_number,
        recipient_name: resolvedAccountName || destinationInfo,
        recipient_accountNumber: dto.destination_account,
        narration,
        description: `Payout of ${dto.currency} ${dto.amount} to ${destinationInfo}`,
        ini_reference: paymentRef,
      });

      await queryRunner.manager.save(Transactions, userDebitTrx);
      await queryRunner.commitTransaction();

      const amountFormatted = `${Number(dto.amount).toLocaleString("en-US", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })} ${dto.currency}`;

      this.sendSingleUserReceipt(userId, {
        direction: "SENT",
        statusLabel: "Withdrawal Successful",
        title:
          dto.destination_type === "bank"
            ? "Bank Withdrawal"
            : "Crypto Withdrawal",
        itemDescription: narration,
        amountFormatted,
        counterpartyLabel: "Destination",
        counterpartyName: destinationInfo,
        reference: paymentRef,
        note:
          dto.destination_type === "bank"
            ? "Your withdrawal was successful. The money will enter your bank account within 1 to 2 business days."
            : "Your crypto withdrawal was successful and is being processed to your wallet.",
      }).catch(() => {});

      this.sendWithdrawalAdminAlert(userId, {
        sourceWalletAccount: userAccount.account_number,
        fallbackUserName: userAccount.account_name || "Pedxo User",
        amountFormatted,
        currency: dto.currency,
        destinationType: dto.destination_type,
        bankName: dto.bank_name,
        bankCode: dto.bank_code,
        accountNumber: dto.destination_account,
        accountHolderName: resolvedAccountName || undefined,
        routingNumber: cleanRouting || undefined,
        nameVerified,
        cryptoNetwork: dto.crypto_network,
        reference: paymentRef,
        openingBalance: `${userOpening.toLocaleString("en-US", {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        })} ${dto.currency}`,
        closingBalance: `${userClosing.toLocaleString("en-US", {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        })} ${dto.currency}`,
      }).catch(() => {});

      return {
        success: true,
        message: "Withdrawal submitted successfully and is processing.",
        reference: paymentRef,
        amount: dto.amount,
        currency: dto.currency,
        destination_type: dto.destination_type,
        destination: destinationInfo,
        bank_name: dto.bank_name,
        destination_account: dto.destination_account,
        account_name: resolvedAccountName || undefined,
        routing_number: cleanRouting || undefined,
        new_balance: userClosing,
        estimated_arrival:
          dto.destination_type === "bank" ? "1-2 business days" : "5-15 minutes",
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
          order: { id: "ASC" },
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
          order: { id: "ASC" },
        });
      }
    }

    return account;
  }

  private async isUserTransferRecipient(account: Account | null) {
    return !!account?.user_id && account.type === AccountTypes.SAVING;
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

      const poolOpeningRaw = parseFloat(poolAccount.balance?.toString() || "0");
      const poolOpening =
        poolOpeningRaw < Math.abs(dto.amount) ? 50000000 : poolOpeningRaw;
      const poolClosing = this.roundMoney(poolOpening - Math.abs(dto.amount));
      poolAccount.balance = poolClosing;
      await queryRunner.manager.save(Account, poolAccount);

      const narration =
        dto.narration ||
        `Wallet top-up deposit of ${dto.currency} ${dto.amount}`;
      const poolName = poolAccount.account_name || `Pedxo ${dto.currency} Settlement Pool`;
      const userName = userAccount.account_name || "Pedxo User";

      // User Credit
      const userCredit = queryRunner.manager.create(Transactions, {
        account_number: userAccount.account_number,
        currency: dto.currency,
        type: TransactionTypes.DEPOSIT,
        status: TransactionStatus.SUCCESSFUL,
        opening_balance: userOpening,
        amount: Math.abs(dto.amount),
        closing_balance: userClosing,
        payment_ref: paymentRef,
        initiator_name: poolName,
        initiator_accountNumber: poolAccount.account_number,
        recipient_name: userName,
        recipient_accountNumber: userAccount.account_number,
        narration,
        description: `Deposit credited to ${userAccount.account_number}`,
        ini_reference: paymentRef,
      });

      // Pool Debit
      const poolDebit = queryRunner.manager.create(Transactions, {
        account_number: poolAccount.account_number,
        currency: dto.currency,
        type: TransactionTypes.PAYOUT,
        status: TransactionStatus.SUCCESSFUL,
        opening_balance: poolOpening,
        amount: -Math.abs(dto.amount),
        closing_balance: poolClosing,
        payment_ref: paymentRef,
        initiator_name: poolName,
        initiator_accountNumber: poolAccount.account_number,
        recipient_name: userName,
        recipient_accountNumber: userAccount.account_number,
        narration,
        description: `Deposit float debited to fund ${userAccount.account_number}`,
        ini_reference: paymentRef,
      });

      await queryRunner.manager.save(Transactions, [userCredit, poolDebit]);
      await queryRunner.commitTransaction();

      if (userAccount.user_id) {
        this.sendSingleUserReceipt(userAccount.user_id, {
          direction: "RECEIVED",
          statusLabel: "Transaction Successful",
          title: "Wallet Deposit",
          itemDescription: narration,
          amountFormatted: `${Math.abs(Number(dto.amount)).toLocaleString("en-US", {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          })} ${dto.currency}`,
          counterpartyLabel: "Funded Account",
          counterpartyName: `${userAccount.account_number} (${dto.currency})`,
          reference: paymentRef,
        }).catch(() => {});
      }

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
  ): "CHECKOUT" | "DEPOSIT" | "TRANSFER" | "PAYOUT" | "CONVERSION" {
    const ref = (trx.payment_ref || "").toUpperCase();
    const text = `${trx.narration || ""} ${trx.description || ""}`.toLowerCase();

    if (ref.startsWith("FX-") || text.includes("fx conversion")) {
      return "CONVERSION";
    }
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

  async getFxRates() {
    if (!this.fxService) {
      throw new BadRequestException("FX service is unavailable.");
    }
    const { rates: usdRates, updated_at } = await this.fxService.getLiveUsdRates();
    const bps = this.getFxCommissionBps();
    const conversion_rates: Record<string, Record<string, number>> = {};
    for (const from of FX_CURRENCIES) {
      conversion_rates[from] = {};
      const fromRate = Number((usdRates as Record<string, number>)[from] ?? 1);
      for (const to of FX_CURRENCIES) {
        if (from === to) {
          conversion_rates[from][to] = 1;
        } else {
          const toRate = Number((usdRates as Record<string, number>)[to] ?? 1);
          const marketRate = toRate / fromRate;
          const effectiveRate = marketRate * (1 - bps / 10000);
          conversion_rates[from][to] = Number(effectiveRate.toFixed(6));
        }
      }
    }
    return {
      usd_rates: usdRates,
      conversion_rates,
      updated_at,
      quote_ttl_seconds: FX_QUOTE_TTL_MS / 1000,
    };
  }

  async createFxQuote(userId: number, dto: CreateFxQuoteDto) {
    if (dto.from_currency === dto.to_currency) {
      throw new BadRequestException("Please choose two different currencies to convert.");
    }
    if (!this.fxService) {
      throw new BadRequestException("FX service is unavailable.");
    }

    const fromAccount = await this.accountRepo.findOne({
      where: {
        user_id: userId,
        currency: dto.from_currency,
        type: AccountTypes.SAVING,
      },
      order: { id: "ASC" },
    });
    if (!fromAccount) {
      throw new BadRequestException(
        `Wallet for currency ${dto.from_currency} not found on your profile.`
      );
    }
    if (fromAccount.is_restricted) {
      throw new ForbiddenException(
        fromAccount.restriction_reason ||
          `Your ${dto.from_currency} wallet is currently restricted.`
      );
    }

    const currentBalance = parseFloat(fromAccount.balance?.toString() || "0");
    let lockedBalance = 0;
    let nextReleaseDate: Date | null = null;
    const holdRepo = this.dataSource.getRepository(WalletSettlementHold);
    if (holdRepo && typeof holdRepo.find === "function") {
      try {
        const activeHolds = await holdRepo.find({
          where: {
            user_id: userId,
            currency: dto.from_currency,
            released: false,
            release_at: MoreThan(new Date()),
          },
          order: { release_at: "ASC" },
        });
        if (Array.isArray(activeHolds) && activeHolds.length > 0) {
          lockedBalance = this.roundMoney(
            activeHolds.reduce((sum, h) => sum + parseFloat(h.amount?.toString() || "0"), 0)
          );
          nextReleaseDate = activeHolds[0]?.release_at || null;
        }
      } catch {
        // Ignore if table not present in isolated unit test
      }
    }

    const withdrawableBalance = Math.max(0, this.roundMoney(currentBalance - lockedBalance));
    const fromAmount = this.roundMoney(dto.amount);
    if (fromAmount > withdrawableBalance) {
      if (lockedBalance > 0 && fromAmount <= currentBalance) {
        const nextRelease = nextReleaseDate
          ? new Date(nextReleaseDate).toLocaleDateString("en-US", {
              month: "short",
              day: "numeric",
              year: "numeric",
            })
          : "the next payout window";
        throw new BadRequestException(
          `${dto.from_currency} ${lockedBalance.toFixed(2)} of your balance is locked from listing payouts until ${nextRelease}. Available to convert now: ${dto.from_currency} ${withdrawableBalance.toFixed(2)}.`
        );
      }
      throw new BadRequestException(
        `Insufficient balance in your ${dto.from_currency} wallet. Available: ${withdrawableBalance.toFixed(2)} ${dto.from_currency}.`
      );
    }

    const { rates: usdRates } = await this.fxService.getLiveUsdRates();
    const fromUsd = Number((usdRates as Record<string, number>)[dto.from_currency] ?? 1);
    const toUsd = Number((usdRates as Record<string, number>)[dto.to_currency] ?? 1);
    if (!Number.isFinite(fromUsd) || fromUsd <= 0 || !Number.isFinite(toUsd) || toUsd <= 0) {
      throw new BadRequestException("Unsupported conversion currency pair.");
    }

    const bps = this.getFxCommissionBps();
    const marketRate = toUsd / fromUsd;
    const effectiveRate = marketRate * (1 - bps / 10000);
    const grossToAmount = fromAmount * marketRate;
    const toAmount = this.roundMoney(fromAmount * effectiveRate);
    const feeAmount = this.roundMoney(Math.max(0, grossToAmount - toAmount));

    if (toAmount < 0.01) {
      throw new BadRequestException(
        `Amount is too small to convert to ${dto.to_currency}.`
      );
    }

    const expiresAt = new Date(Date.now() + FX_QUOTE_TTL_MS);
    const quoteRepo = this.dataSource.getRepository(FxConversionQuote);
    const quote = quoteRepo.create({
      id: randomUUID(),
      user_id: userId,
      from_currency: dto.from_currency,
      to_currency: dto.to_currency,
      from_amount: fromAmount,
      market_rate: Number(marketRate.toFixed(8)),
      effective_rate: Number(effectiveRate.toFixed(8)),
      fee_bps: bps,
      fee_amount: feeAmount,
      to_amount: toAmount,
      expires_at: expiresAt,
      used: false,
      payment_ref: null,
    });
    await quoteRepo.save(quote);

    return {
      quote_id: quote.id,
      from_currency: quote.from_currency,
      to_currency: quote.to_currency,
      from_amount: fromAmount,
      to_amount: toAmount,
      rate: Number(effectiveRate.toFixed(6)),
      expires_at: expiresAt.toISOString(),
      valid_for_seconds: FX_QUOTE_TTL_MS / 1000,
    };
  }

  async executeFxConversion(userId: number, dto: ExecuteFxConversionDto) {
    if (!dto.pin) {
      throw new BadRequestException("Transaction PIN is required.");
    }
    const pinValid = await this.authService.verifyPin(userId, dto.pin);
    if (!pinValid) {
      throw new BadRequestException("Invalid transaction PIN.");
    }

    const quoteLookup = await this.dataSource
      .getRepository(FxConversionQuote)
      .findOne({ where: { id: dto.quote_id, user_id: userId } });

    if (!quoteLookup) {
      throw new NotFoundException("Conversion quote not found.");
    }
    if (quoteLookup.used) {
      throw new BadRequestException("This conversion quote has already been used.");
    }
    if (new Date(quoteLookup.expires_at).getTime() <= Date.now()) {
      throw new BadRequestException(
        "Conversion rate has expired. Please refresh to lock a new 5-minute rate."
      );
    }

    const fromCurrency = quoteLookup.from_currency as Currency;
    const toCurrency = quoteLookup.to_currency as Currency;
    const ensuredFromPool = await this.getOrCreatePoolAccount(fromCurrency);
    const ensuredToPool = await this.getOrCreatePoolAccount(toCurrency);
    const paymentRef = this.generateRef("FX");

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const quote = await queryRunner.manager.findOne(FxConversionQuote, {
        where: { id: dto.quote_id, user_id: userId },
        lock: { mode: "pessimistic_write" },
      });

      if (!quote) {
        throw new NotFoundException("Conversion quote not found.");
      }
      if (quote.used) {
        throw new BadRequestException("This conversion quote has already been used.");
      }
      if (new Date(quote.expires_at).getTime() <= Date.now()) {
        throw new BadRequestException(
          "Conversion rate has expired. Please refresh to lock a new 5-minute rate."
        );
      }

      const ownerUser = await queryRunner.manager.findOne(User, {
        where: { id: userId },
      });
      if (ownerUser?.is_restricted) {
        throw new ForbiddenException(
          ownerUser.restriction_reason ||
            "Your account is currently restricted."
        );
      }

      const userAccounts = await queryRunner.manager.find(Account, {
        where: {
          user_id: userId,
          currency: In([fromCurrency, toCurrency]),
          type: AccountTypes.SAVING,
        },
        order: { id: "ASC" },
        lock: { mode: "pessimistic_write" },
      });

      const fromAccount = userAccounts.find((a) => a.currency === fromCurrency);
      let toAccount = userAccounts.find((a) => a.currency === toCurrency);

      if (!toAccount && typeof queryRunner.manager.getRepository === "function") {
        const ownerName = ownerUser
          ? [ownerUser.first_name, ownerUser.last_name].filter(Boolean).join(" ").trim() ||
            ownerUser.email
          : "Pedxo User";
        toAccount = await createSavingWalletWithUniqueNumber(
          queryRunner.manager.getRepository(Account),
          {
            user_id: userId,
            account_name: ownerName,
            currency: toCurrency,
          },
        );
      }

      if (!fromAccount || !toAccount) {
        throw new BadRequestException(
          "Required currency wallets were not found on your profile."
        );
      }
      if (fromAccount.is_restricted) {
        throw new ForbiddenException(
          fromAccount.restriction_reason ||
            `Your ${fromCurrency} wallet is currently restricted.`
        );
      }
      if (toAccount.is_restricted) {
        throw new ForbiddenException(
          toAccount.restriction_reason ||
            `Your ${toCurrency} wallet is currently restricted.`
        );
      }

      const fromAmount = this.roundMoney(parseFloat(quote.from_amount.toString()));
      const toAmount = this.roundMoney(parseFloat(quote.to_amount.toString()));
      const fromOpening = parseFloat(fromAccount.balance?.toString() || "0");

      if (fromOpening < fromAmount) {
        throw new BadRequestException(
          `Insufficient balance in your ${fromCurrency} wallet. Current: ${fromOpening.toFixed(2)}, required: ${fromAmount.toFixed(2)}.`
        );
      }

      if (typeof queryRunner.manager.find === "function") {
        const activeHolds = await queryRunner.manager.find(WalletSettlementHold, {
          where: {
            user_id: userId,
            currency: fromCurrency,
            released: false,
            release_at: MoreThan(new Date()),
          },
          order: { release_at: "ASC" },
        });
        if (Array.isArray(activeHolds) && activeHolds.length > 0) {
          const lockedBalance = this.roundMoney(
            activeHolds.reduce((sum, h) => sum + parseFloat(h.amount?.toString() || "0"), 0)
          );
          const withdrawable = Math.max(0, this.roundMoney(fromOpening - lockedBalance));
          if (fromAmount > withdrawable) {
            const nextRelease = activeHolds[0]?.release_at
              ? new Date(activeHolds[0].release_at).toLocaleDateString("en-US", {
                  month: "short",
                  day: "numeric",
                  year: "numeric",
                })
              : "the next payout window";
            throw new BadRequestException(
              `${fromCurrency} ${lockedBalance.toFixed(2)} of your wallet balance is locked from listing payouts until ${nextRelease}. Available to convert now: ${fromCurrency} ${withdrawable.toFixed(2)}.`
            );
          }
        }
      }

      const poolIds = [ensuredFromPool.id, ensuredToPool.id].sort((a, b) => a - b);
      const poolAccounts = await queryRunner.manager.find(Account, {
        where: { id: In(poolIds) },
        order: { id: "ASC" },
        lock: { mode: "pessimistic_write" },
      });
      const fromPool = poolAccounts.find((p) => p.id === ensuredFromPool.id);
      const toPool = poolAccounts.find((p) => p.id === ensuredToPool.id);

      const fromClosing = this.roundMoney(fromOpening - fromAmount);
      const toOpening = parseFloat(toAccount.balance?.toString() || "0");
      const toClosing = this.roundMoney(toOpening + toAmount);

      fromAccount.balance = fromClosing;
      toAccount.balance = toClosing;
      await queryRunner.manager.save(Account, [fromAccount, toAccount]);

      let commissionCredited = 0;
      let commissionTrx: Transactions | null = null;
      const commissionEmail = this.getCommissionEmail();
      const feeAmount = this.roundMoney(parseFloat(quote.fee_amount?.toString() || "0"));
      if (feeAmount > 0 && commissionEmail) {
        const commissionUser = await queryRunner.manager.findOne(User, {
          where: { email: commissionEmail },
        });
        if (
          commissionUser &&
          commissionUser.email?.toLowerCase() === commissionEmail &&
          commissionUser.id !== userId
        ) {
          let commissionAccount = await queryRunner.manager.findOne(Account, {
            where: {
              user_id: commissionUser.id,
              currency: toCurrency,
              type: AccountTypes.SAVING,
            },
            lock: { mode: "pessimistic_write" },
          });
          if (!commissionAccount && typeof queryRunner.manager.getRepository === "function") {
            const commOwnerName =
              [commissionUser.first_name, commissionUser.last_name]
                .filter(Boolean)
                .join(" ")
                .trim() || commissionUser.email;
            commissionAccount = await createSavingWalletWithUniqueNumber(
              queryRunner.manager.getRepository(Account),
              {
                user_id: commissionUser.id,
                account_name: commOwnerName,
                currency: toCurrency,
              },
            );
          }
          if (commissionAccount && !commissionAccount.is_restricted) {
            const commOpening = parseFloat(commissionAccount.balance?.toString() || "0");
            const commClosing = this.roundMoney(commOpening + feeAmount);
            commissionAccount.balance = commClosing;
            await queryRunner.manager.save(Account, commissionAccount);
            commissionCredited = feeAmount;
            commissionTrx = queryRunner.manager.create(Transactions, {
              account_number: commissionAccount.account_number,
              currency: toCurrency,
              type: TransactionTypes.DEPOSIT,
              status: TransactionStatus.SUCCESSFUL,
              opening_balance: commOpening,
              amount: feeAmount,
              closing_balance: commClosing,
              payment_ref: `${paymentRef}-fee`,
              initiator_name: fromAccount.account_name,
              initiator_accountNumber: fromAccount.account_number,
              recipient_name: commissionAccount.account_name,
              recipient_accountNumber: commissionAccount.account_number,
              narration: `FX Conversion Commission (${(Number(quote.fee_bps || DEFAULT_FX_COMMISSION_BPS) / 100).toFixed(1)}%): ${fromCurrency} to ${toCurrency}`,
              description: `FX commission from ${fromAccount.account_name} (${fromAmount.toFixed(2)} ${fromCurrency} -> ${toAmount.toFixed(2)} ${toCurrency})`,
              ini_reference: quote.id,
            });
          }
        }
      }

      if (fromPool && toPool) {
        fromPool.balance = this.roundMoney(
          parseFloat(fromPool.balance?.toString() || "0") + fromAmount
        );
        toPool.balance = this.roundMoney(
          parseFloat(toPool.balance?.toString() || "0") - (toAmount + commissionCredited)
        );
        await queryRunner.manager.save(Account, [fromPool, toPool]);
      }

      const debitTrx = queryRunner.manager.create(Transactions, {
        account_number: fromAccount.account_number,
        currency: fromCurrency,
        type: TransactionTypes.PAYOUT,
        status: TransactionStatus.SUCCESSFUL,
        opening_balance: fromOpening,
        amount: -fromAmount,
        closing_balance: fromClosing,
        payment_ref: paymentRef,
        initiator_name: fromAccount.account_name,
        initiator_accountNumber: fromAccount.account_number,
        recipient_name: toAccount.account_name,
        recipient_accountNumber: toAccount.account_number,
        narration: `FX Conversion: ${fromCurrency} to ${toCurrency}`,
        description: `Converted ${fromAmount.toFixed(2)} ${fromCurrency} to ${toAmount.toFixed(2)} ${toCurrency}`,
        ini_reference: quote.id,
      });

      const creditTrx = queryRunner.manager.create(Transactions, {
        account_number: toAccount.account_number,
        currency: toCurrency,
        type: TransactionTypes.DEPOSIT,
        status: TransactionStatus.SUCCESSFUL,
        opening_balance: toOpening,
        amount: toAmount,
        closing_balance: toClosing,
        payment_ref: paymentRef,
        initiator_name: fromAccount.account_name,
        initiator_accountNumber: fromAccount.account_number,
        recipient_name: toAccount.account_name,
        recipient_accountNumber: toAccount.account_number,
        narration: `FX Conversion: ${fromCurrency} to ${toCurrency}`,
        description: `Received ${toAmount.toFixed(2)} ${toCurrency} from ${fromAmount.toFixed(2)} ${fromCurrency}`,
        ini_reference: quote.id,
      });

      await queryRunner.manager.save(
        Transactions,
        commissionTrx ? [debitTrx, creditTrx, commissionTrx] : [debitTrx, creditTrx],
      );

      quote.used = true;
      quote.payment_ref = paymentRef;
      await queryRunner.manager.save(FxConversionQuote, quote);

      await queryRunner.commitTransaction();

      this.sendSingleUserReceipt(userId, {
        direction: "CONVERTED",
        statusLabel: "Transaction Successful",
        title: `Currency Conversion (${fromCurrency} → ${toCurrency})`,
        itemDescription: `Converted ${fromAmount.toFixed(2)} ${fromCurrency} to ${toAmount.toFixed(2)} ${toCurrency} (Rate: 1 ${fromCurrency} = ${Number(quote.effective_rate).toFixed(4)} ${toCurrency})`,
        amountFormatted: `${toAmount.toLocaleString("en-US", {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        })} ${toCurrency}`,
        counterpartyLabel: "Converted From",
        counterpartyName: `${fromAmount.toLocaleString("en-US", {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        })} ${fromCurrency}`,
        reference: paymentRef,
      }).catch(() => {});

      return {
        success: true,
        message: "Currency converted successfully.",
        reference: paymentRef,
        from_currency: fromCurrency,
        to_currency: toCurrency,
        from_amount: fromAmount,
        to_amount: toAmount,
        rate: Number(quote.effective_rate),
        new_from_balance: fromClosing,
        new_to_balance: toClosing,
      };
    } catch (err) {
      await queryRunner.rollbackTransaction();
      if (
        err instanceof BadRequestException ||
        err instanceof NotFoundException ||
        err instanceof ForbiddenException
      ) {
        throw err;
      }
      throw new BadRequestException(
        `FX conversion failed: ${err.message || "Unknown error"}`
      );
    } finally {
      await queryRunner.release();
    }
  }

  private async sendSingleUserReceipt(
    userId: number,
    params: {
      direction: "SENT" | "RECEIVED" | "CONVERTED";
      statusLabel?: string;
      title: string;
      itemDescription: string;
      amountFormatted: string;
      counterpartyLabel: string;
      counterpartyName: string;
      reference: string;
      note?: string;
    },
  ): Promise<void> {
    if (!this.mailService) return;
    const userRepo = this.dataSource.getRepository(User);
    if (!userRepo || typeof userRepo.findOne !== "function") return;
    const user = await userRepo.findOne({ where: { id: userId } }).catch(() => null);
    if (!user?.email) return;
    const recipientName =
      [user.first_name, user.last_name].filter(Boolean).join(" ").trim() ||
      user.email;
    await this.mailService.sendTransactionReceiptEmail({
      toEmail: user.email,
      recipientName,
      direction: params.direction,
      statusLabel: params.statusLabel || "Transaction Successful",
      title: params.title,
      itemDescription: params.itemDescription,
      amountFormatted: params.amountFormatted,
      counterpartyLabel: params.counterpartyLabel,
      counterpartyName: params.counterpartyName,
      reference: params.reference,
      note: params.note,
      timestamp: new Date(),
    });
  }

  private async sendWithdrawalAdminAlert(
    userId: number,
    params: {
      sourceWalletAccount: string;
      fallbackUserName: string;
      amountFormatted: string;
      currency: string;
      destinationType: "bank" | "crypto";
      bankName?: string;
      bankCode?: string;
      accountNumber: string;
      accountHolderName?: string;
      routingNumber?: string;
      nameVerified?: boolean;
      cryptoNetwork?: string;
      reference: string;
      openingBalance: string;
      closingBalance: string;
    }
  ): Promise<void> {
    if (!this.mailService || typeof this.mailService.sendWithdrawalAdminAlertEmail !== "function") {
      return;
    }
    const userRepo = this.dataSource.getRepository(User);
    const user =
      userRepo && typeof userRepo.findOne === "function"
        ? await userRepo.findOne({ where: { id: userId } }).catch(() => null)
        : null;
    const userName = user
      ? [user.first_name, user.last_name].filter(Boolean).join(" ").trim() ||
        user.email ||
        params.fallbackUserName
      : params.fallbackUserName;

    await this.mailService.sendWithdrawalAdminAlertEmail({
      toEmails: this.getWithdrawalAlertEmails(),
      userName,
      userEmail: user?.email || "—",
      userId,
      sourceWalletAccount: params.sourceWalletAccount,
      amountFormatted: params.amountFormatted,
      currency: params.currency,
      destinationType: params.destinationType,
      bankName: params.bankName,
      bankCode: params.bankCode,
      accountNumber: params.accountNumber,
      accountHolderName: params.accountHolderName,
      routingNumber: params.routingNumber,
      nameVerified: params.nameVerified,
      cryptoNetwork: params.cryptoNetwork,
      reference: params.reference,
      openingBalance: params.openingBalance,
      closingBalance: params.closingBalance,
      timestamp: new Date(),
    });
  }

  private generateRef(prefix = "TRX"): string {
    const timestamp = Date.now();
    const rand = Math.random().toString(36).substring(2, 7).toUpperCase();
    return `${prefix}-${timestamp}-${rand}`;
  }
}
