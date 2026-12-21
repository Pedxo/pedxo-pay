import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  UnauthorizedException,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { JwtService } from "@nestjs/jwt";
import { randomUUID } from "node:crypto";
import { DataSource, In, Like, Repository } from "typeorm";
import * as bcrypt from "bcrypt";
import { AdminUser } from "../entities/admin-user.entity";
import { User } from "src/modules/account/entities/user.entity";
import { Account } from "src/modules/account/entities/account.entity";
import { Transactions } from "src/modules/transactions/entities/transaction.entity";
import { AccountTypes, Currency } from "src/modules/account/dto/account.dto";
import {
  TransactionStatus,
  TransactionTypes,
} from "src/modules/transactions/transactionEnum/transaction.enum";
import { CheckoutEvent, CheckoutSession, Merchant } from "../checkout.entities";
import { WalletSettlementHold } from "../entities/settlement-hold.entity";
import {
  AdminBootstrapDto,
  AdminDirectRefundDto,
  AdminLoginDto,
  AdminRefundTransactionDto,
  AdminTopUpDto,
  RestrictTargetDto,
} from "../dto/sexyyo-admin.dto";
import { SexyyoTransactionService } from "./sexyyo-transaction.service";
import { validateStrongPassword } from "../utils/credential-policy";

@Injectable()
export class SexyyoAdminService implements OnModuleInit {
  private readonly logger = new Logger(SexyyoAdminService.name);
  private loginAttemptsMap = new Map<
    string,
    { count: number; lockedUntil: number; windowStart: number }
  >();

  constructor(
    @InjectRepository(AdminUser) private adminRepo: Repository<AdminUser>,
    @InjectRepository(User) private userRepo: Repository<User>,
    @InjectRepository(Account) private accountRepo: Repository<Account>,
    @InjectRepository(Transactions) private trxRepo: Repository<Transactions>,
    private jwtService: JwtService,
    private transactionService: SexyyoTransactionService,
    private dataSource: DataSource
  ) {}

  async onModuleInit() {
    await this.ensureSeedAdmin();
  }

  private async ensureSeedAdmin() {
    const seedEmail = process.env.ADMIN_SEED_EMAIL?.toLowerCase().trim();
    const seedPassword = process.env.ADMIN_SEED_PASSWORD?.trim();
    if (!seedEmail || !seedPassword) {
      return;
    }

    try {
      const existing = await this.adminRepo.findOne({ where: { email: seedEmail } });
      if (!existing) {
        const password_hash = await bcrypt.hash(seedPassword, 12);
        const admin = this.adminRepo.create({
          email: seedEmail,
          password_hash,
          full_name: process.env.ADMIN_SEED_NAME?.trim() || "Super Admin",
          role: "super_admin",
          is_active: true,
        });
        await this.adminRepo.save(admin);
        this.logger.log(`Seeded initial admin user: ${seedEmail}`);
      } else {
        const matches = await bcrypt.compare(seedPassword, existing.password_hash);
        if (!matches || !existing.is_active) {
          const password_hash = await bcrypt.hash(seedPassword, 12);
          await this.adminRepo.update(existing.id, {
            password_hash,
            is_active: true,
          });
          this.logger.log(`Synchronized seeded admin credentials: ${seedEmail}`);
        }
      }
    } catch (err) {
      this.logger.warn(`Admin auto-seed skipped: ${err?.message || err}`);
    }
  }

  async bootstrap(dto: AdminBootstrapDto) {
    const count = await this.adminRepo.count();
    if (count > 0) {
      throw new ForbiddenException(
        "Admin account already exists. Bootstrap is disabled once an admin is created."
      );
    }

    const pwError = validateStrongPassword(dto.password, { email: dto.email });
    if (pwError) {
      throw new BadRequestException(pwError);
    }

    const cleanEmail = dto.email.toLowerCase().trim();
    const password_hash = await bcrypt.hash(dto.password, 12);
    const admin = await this.adminRepo.save(
      this.adminRepo.create({
        email: cleanEmail,
        password_hash,
        full_name: dto.full_name?.trim() || "Super Admin",
        role: "super_admin",
        is_active: true,
      })
    );

    return {
      success: true,
      admin: this.sanitizeAdmin(admin),
    };
  }

  async login(dto: AdminLoginDto) {
    const cleanEmail = dto.email.toLowerCase().trim();
    const now = Date.now();
    const attempt = this.loginAttemptsMap.get(cleanEmail);

    if (attempt && attempt.lockedUntil > now) {
      throw new UnauthorizedException(
        "Too many failed admin login attempts. Temporarily locked for 5 minutes."
      );
    }

    const secret = process.env.ADMIN_JWT_SECRET?.trim();
    if (!secret) {
      throw new UnauthorizedException("Server ADMIN_JWT_SECRET configuration is missing.");
    }

    const seedEmail = process.env.ADMIN_SEED_EMAIL?.toLowerCase().trim();
    if (seedEmail && cleanEmail === seedEmail) {
      await this.ensureSeedAdmin();
    }

    const admin = await this.adminRepo.findOne({ where: { email: cleanEmail } });
    const valid = admin ? await bcrypt.compare(dto.password, admin.password_hash) : false;

    if (!admin || !valid) {
      const windowExpired = !attempt || now - attempt.windowStart > 15 * 60 * 1000;
      const nextCount = windowExpired ? 1 : attempt.count + 1;
      const windowStart = windowExpired ? now : attempt.windowStart;
      if (nextCount >= 5) {
        this.loginAttemptsMap.set(cleanEmail, {
          count: nextCount,
          lockedUntil: now + 5 * 60 * 1000,
          windowStart,
        });
        throw new UnauthorizedException(
          "Too many failed admin login attempts. Temporarily locked for 5 minutes."
        );
      }
      this.loginAttemptsMap.set(cleanEmail, { count: nextCount, lockedUntil: 0, windowStart });
      throw new UnauthorizedException("Invalid admin email or password.");
    }

    if (!admin.is_active) {
      throw new ForbiddenException("This admin account has been deactivated.");
    }

    this.loginAttemptsMap.delete(cleanEmail);
    await this.adminRepo.update(admin.id, { last_login_at: new Date() });

    const token = await this.jwtService.signAsync(
      {
        sub: admin.id,
        email: admin.email,
        role: admin.role,
        type: "admin",
      },
      { secret, expiresIn: "12h" }
    );

    return {
      message: "Admin authenticated.",
      token,
      admin: this.sanitizeAdmin(admin),
    };
  }

  sanitizeAdmin(admin: AdminUser) {
    return {
      id: admin.id,
      email: admin.email,
      full_name: admin.full_name,
      role: admin.role,
      is_active: admin.is_active,
      last_login_at: admin.last_login_at,
      created_at: admin.created_at,
    };
  }

  async listUsers(search = "", limit = 50, offset = 0) {
    const trimmed = search.trim();
    const where = trimmed
      ? [
          { email: Like(`%${trimmed}%`) },
          { first_name: Like(`%${trimmed}%`) },
          { last_name: Like(`%${trimmed}%`) },
        ]
      : undefined;

    const [users, total] = await this.userRepo.findAndCount({
      where,
      relations: ["accounts"],
      order: { id: "DESC" },
      take: Math.min(limit, 100),
      skip: Math.max(offset, 0),
    });

    return {
      total,
      items: users.map((u) => ({
        id: u.id,
        email: u.email,
        first_name: u.first_name,
        last_name: u.last_name,
        email_verified: !!u.email_verified,
        is_restricted: !!u.is_restricted,
        restriction_reason: u.restriction_reason || null,
        created_at: u.created_at,
        accounts: (u.accounts || [])
          .filter((a) => a.type === AccountTypes.SAVING)
          .map((a) => ({
            id: a.id,
            account_number: a.account_number,
            currency: a.currency,
            balance: parseFloat(a.balance?.toString() || "0"),
            is_restricted: !!a.is_restricted,
            restriction_reason: a.restriction_reason || null,
          })),
      })),
    };
  }

  async restrictUser(userId: number, dto: RestrictTargetDto) {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException("User not found.");
    }

    const reason = dto.is_restricted
      ? dto.reason?.trim() || "Restricted by administrator."
      : null;

    await this.userRepo.update(user.id, {
      is_restricted: dto.is_restricted,
      restriction_reason: reason,
    });

    return {
      success: true,
      user_id: user.id,
      email: user.email,
      is_restricted: dto.is_restricted,
      restriction_reason: reason,
    };
  }

  async restrictWallet(accountId: number, dto: RestrictTargetDto) {
    const account = await this.accountRepo.findOne({ where: { id: accountId } });
    if (!account) {
      throw new NotFoundException("Wallet account not found.");
    }

    const reason = dto.is_restricted
      ? dto.reason?.trim() || `${account.currency} wallet restricted by administrator.`
      : null;

    await this.accountRepo.update(account.id, {
      is_restricted: dto.is_restricted,
      restriction_reason: reason,
    });

    return {
      success: true,
      account_id: account.id,
      account_number: account.account_number,
      currency: account.currency,
      is_restricted: dto.is_restricted,
      restriction_reason: reason,
    };
  }

  async topUpWallet(dto: AdminTopUpDto) {
    return this.transactionService.depositTopUp({
      account_number: dto.account_number,
      currency: dto.currency,
      amount: dto.amount,
      narration: dto.narration,
    });
  }

  async listTransactions(limit = 50, offset = 0) {
    const [items, total] = await this.trxRepo.findAndCount({
      order: { created_at: "DESC", id: "DESC" },
      take: Math.min(limit, 100),
      skip: Math.max(offset, 0),
    });

    const refs = [
      ...new Set(
        items
          .flatMap((t) => [t.payment_ref, t.ini_reference])
          .filter((v): v is string => typeof v === "string" && v.length > 0)
      ),
    ];
    const reversals = refs.length
      ? await this.trxRepo.find({
          where: { type: TransactionTypes.REVERSAL, ini_reference: In(refs) },
          select: ["ini_reference"],
        })
      : [];
    const refundedRefs = new Set(reversals.map((r) => r.ini_reference));

    const sessionIds = [
      ...new Set(
        items
          .map((t) => t.ini_reference)
          .filter((v): v is string => typeof v === "string" && /^[\da-f-]{36}$/i.test(v))
      ),
    ];
    const sessions = sessionIds.length
      ? await this.dataSource.getRepository(CheckoutSession).findBy({ id: In(sessionIds) })
      : [];
    const sessionMap = new Map(sessions.map((s) => [s.id, s]));

    const accountNums = [
      ...new Set(
        items
          .flatMap((t) => [t.initiator_accountNumber, t.recipient_accountNumber])
          .filter((v): v is string => typeof v === "string" && v.length > 0)
      ),
    ];
    const accounts = accountNums.length
      ? await this.accountRepo.find({
          where: { account_number: In(accountNums) },
          select: ["account_number", "type", "currency"],
        })
      : [];
    const accountMap = new Map(accounts.map((a) => [a.account_number, a]));

    return {
      total,
      items: items.map((t) => {
        const numericAmount = parseFloat(t.amount?.toString() || "0");
        const matchedSession = t.ini_reference
          ? sessionMap.get(t.ini_reference)
          : undefined;
        const alreadyRefunded =
          matchedSession?.status === "refunded" ||
          (t.payment_ref ? refundedRefs.has(t.payment_ref) : false) ||
          (t.ini_reference ? refundedRefs.has(t.ini_reference) : false);

        const initAcc = accountMap.get(t.initiator_accountNumber);
        const recAcc = accountMap.get(t.recipient_accountNumber);
        const isUserToUser =
          Boolean(initAcc && recAcc) &&
          initAcc?.type === AccountTypes.SAVING &&
          recAcc?.type === AccountTypes.SAVING &&
          t.initiator_accountNumber !== t.recipient_accountNumber;

        const isFxOrRefund =
          t.type === TransactionTypes.REVERSAL ||
          (t.payment_ref || "").toUpperCase().startsWith("FX-") ||
          (t.payment_ref || "").toUpperCase().startsWith("RFD-");

        const isRefundable =
          !alreadyRefunded &&
          !isFxOrRefund &&
          t.status === TransactionStatus.SUCCESSFUL &&
          numericAmount > 0 &&
          (matchedSession ? matchedSession.status === "paid" : isUserToUser);

        return {
          id: t.id,
          account_number: t.account_number,
          currency: t.currency || recAcc?.currency || initAcc?.currency || "USD",
          type: t.type,
          status: t.status,
          amount: numericAmount,
          closing_balance: parseFloat(t.closing_balance?.toString() || "0"),
          payment_ref: t.payment_ref,
          ini_reference: t.ini_reference,
          initiator_name: t.initiator_name,
          initiator_accountNumber: t.initiator_accountNumber,
          recipient_name: t.recipient_name,
          recipient_accountNumber: t.recipient_accountNumber,
          narration: t.narration,
          description: t.description,
          already_refunded: alreadyRefunded,
          is_refundable: isRefundable,
          created_at: t.created_at,
        };
      }),
    };
  }

  private roundMoney(n: number): number {
    return Math.round(n * 100) / 100;
  }

  async refundTransaction(
    adminId: number,
    transactionId: number,
    dto: AdminRefundTransactionDto
  ) {
    if (!dto?.confirmed) {
      throw new BadRequestException(
        "Admin reconfirmation is required before executing a refund."
      );
    }

    const trx = await this.trxRepo.findOne({ where: { id: transactionId } });
    if (!trx) {
      throw new NotFoundException("Transaction not found.");
    }
    if (
      trx.type === TransactionTypes.REVERSAL ||
      trx.status !== TransactionStatus.SUCCESSFUL ||
      (trx.payment_ref || "").toUpperCase().startsWith("FX-") ||
      (trx.payment_ref || "").toUpperCase().startsWith("RFD-")
    ) {
      throw new BadRequestException("This transaction cannot be refunded.");
    }

    const checkRefs = [trx.payment_ref, trx.ini_reference].filter(
      (v): v is string => typeof v === "string" && v.length > 0
    );
    if (checkRefs.length > 0) {
      const existingReversal = await this.trxRepo.findOne({
        where: { type: TransactionTypes.REVERSAL, ini_reference: In(checkRefs) },
      });
      if (existingReversal) {
        throw new BadRequestException("This transaction has already been refunded.");
      }
    }

    const isUuid =
      typeof trx.ini_reference === "string" &&
      /^[\da-f-]{36}$/i.test(trx.ini_reference);

    if (isUuid) {
      const session = await this.dataSource
        .getRepository(CheckoutSession)
        .findOneBy({ id: trx.ini_reference });
      if (session) {
        return this.refundCheckoutSessionAsAdmin(
          adminId,
          session.id,
          dto.reason?.trim()
        );
      }
    }

    const refundingAccountNumber = trx.recipient_accountNumber;
    const fundeeAccountNumber = trx.initiator_accountNumber;
    if (
      !refundingAccountNumber ||
      !fundeeAccountNumber ||
      refundingAccountNumber === fundeeAccountNumber
    ) {
      throw new BadRequestException(
        "Only user-to-user payments and checkouts can be refunded."
      );
    }

    const refundAmount = this.roundMoney(Math.abs(parseFloat(trx.amount.toString())));
    return this.executeUserToUserRefund(
      refundingAccountNumber,
      fundeeAccountNumber,
      trx.currency,
      refundAmount,
      trx.payment_ref || `TRX-${trx.id}`,
      dto.reason?.trim(),
      adminId
    );
  }

  async directRefund(adminId: number, dto: AdminDirectRefundDto) {
    if (!dto?.confirmed) {
      throw new BadRequestException(
        "Admin reconfirmation is required before executing a refund."
      );
    }
    const fromAcc = dto.from_account_number.trim();
    const toAcc = dto.to_account_number.trim();
    if (fromAcc === toAcc) {
      throw new BadRequestException(
        "Refunding user wallet and fundee recipient wallet must be different."
      );
    }
    return this.executeUserToUserRefund(
      fromAcc,
      toAcc,
      dto.currency,
      this.roundMoney(dto.amount),
      "ADMIN-MANUAL",
      dto.reason?.trim(),
      adminId
    );
  }

  private async executeUserToUserRefund(
    refundingAccountNumber: string,
    fundeeAccountNumber: string,
    currency: Currency,
    refundAmount: number,
    originalRef: string,
    reason?: string,
    adminId?: number
  ) {
    if (!Number.isFinite(refundAmount) || refundAmount <= 0) {
      throw new BadRequestException("Refund amount must be greater than zero.");
    }

    const paymentRef = `RFD-${Date.now()}-${Math.random()
      .toString(36)
      .substring(2, 7)
      .toUpperCase()}`;

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const lookup = await queryRunner.manager.find(Account, {
        where: {
          account_number: In([refundingAccountNumber, fundeeAccountNumber]),
          currency,
          type: AccountTypes.SAVING,
        },
        order: { id: "ASC" },
        lock: { mode: "pessimistic_write" },
      });

      const refundingAccount = lookup.find(
        (a) => a.account_number === refundingAccountNumber
      );
      const fundeeAccount = lookup.find(
        (a) => a.account_number === fundeeAccountNumber
      );

      if (!refundingAccount || !fundeeAccount) {
        throw new BadRequestException(
          "Only user-to-user payments and checkouts can be refunded (matching currency wallets not found)."
        );
      }

      const refundingOpening = parseFloat(
        refundingAccount.balance?.toString() || "0"
      );
      if (refundingOpening < refundAmount) {
        throw new BadRequestException(
          `Insufficient balance: ${refundingAccount.account_name} (${refundingAccount.account_number}) has ${currency} ${refundingOpening.toFixed(
            2
          )}, but ${currency} ${refundAmount.toFixed(2)} is required to process this refund.`
        );
      }

      const fundeeOpening = parseFloat(fundeeAccount.balance?.toString() || "0");
      const refundingClosing = this.roundMoney(refundingOpening - refundAmount);
      const fundeeClosing = this.roundMoney(fundeeOpening + refundAmount);

      refundingAccount.balance = refundingClosing;
      fundeeAccount.balance = fundeeClosing;
      await queryRunner.manager.save(Account, [refundingAccount, fundeeAccount]);

      const reasonNote = reason ? `: ${reason}` : "";
      const debitRow = queryRunner.manager.create(Transactions, {
        account_number: refundingAccount.account_number,
        currency,
        type: TransactionTypes.REVERSAL,
        status: TransactionStatus.SUCCESSFUL,
        opening_balance: refundingOpening,
        amount: -refundAmount,
        closing_balance: refundingClosing,
        payment_ref: paymentRef,
        initiator_name: refundingAccount.account_name,
        initiator_accountNumber: refundingAccount.account_number,
        recipient_name: fundeeAccount.account_name,
        recipient_accountNumber: fundeeAccount.account_number,
        narration: `Admin Refund to ${fundeeAccount.account_name}${reasonNote}`.slice(
          0,
          180
        ),
        description: `Refunded ${currency} ${refundAmount.toFixed(
          2
        )} to ${fundeeAccount.account_name} (Ref: ${originalRef}, Admin #${adminId ?? "system"})`.slice(
          0,
          240
        ),
        ini_reference: originalRef,
      });

      const creditRow = queryRunner.manager.create(Transactions, {
        account_number: fundeeAccount.account_number,
        currency,
        type: TransactionTypes.REVERSAL,
        status: TransactionStatus.SUCCESSFUL,
        opening_balance: fundeeOpening,
        amount: refundAmount,
        closing_balance: fundeeClosing,
        payment_ref: paymentRef,
        initiator_name: refundingAccount.account_name,
        initiator_accountNumber: refundingAccount.account_number,
        recipient_name: fundeeAccount.account_name,
        recipient_accountNumber: fundeeAccount.account_number,
        narration: `Refund Received from ${refundingAccount.account_name}${reasonNote}`.slice(
          0,
          180
        ),
        description: `Received ${currency} ${refundAmount.toFixed(
          2
        )} refund from ${refundingAccount.account_name} (Ref: ${originalRef})`.slice(
          0,
          240
        ),
        ini_reference: originalRef,
      });

      await queryRunner.manager.save(Transactions, [debitRow, creditRow]);
      await queryRunner.commitTransaction();

      return {
        success: true,
        message: `Refunded ${currency} ${refundAmount.toFixed(2)} from ${refundingAccount.account_name} to ${fundeeAccount.account_name}.`,
        reference: paymentRef,
        currency,
        amount: refundAmount,
        debited_from: {
          name: refundingAccount.account_name,
          account_number: refundingAccount.account_number,
          new_balance: refundingClosing,
        },
        credited_to: {
          name: fundeeAccount.account_name,
          account_number: fundeeAccount.account_number,
          new_balance: fundeeClosing,
        },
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
        `Refund failed: ${err?.message || "Unknown error"}`
      );
    } finally {
      await queryRunner.release();
    }
  }

  private async refundCheckoutSessionAsAdmin(
    adminId: number,
    sessionId: string,
    reason?: string
  ) {
    return this.dataSource.transaction(async (manager) => {
      const session = await manager.findOne(CheckoutSession, {
        where: { id: sessionId },
        lock: { mode: "pessimistic_write" },
      });
      if (!session) {
        throw new NotFoundException("Checkout session not found.");
      }
      if (session.status === "refunded") {
        throw new BadRequestException("This checkout session has already been refunded.");
      }
      if (
        session.status !== "paid" ||
        session.payer_id == null ||
        !session.paid_currency ||
        session.paid_amount_minor == null
      ) {
        throw new BadRequestException("Only paid checkouts can be refunded.");
      }

      const merchant = await manager.findOneByOrFail(Merchant, {
        slug: session.merchant_slug,
      });
      const currency = session.paid_currency;
      const totalMinor = session.paid_amount_minor;
      const totalMajor = totalMinor / 100;
      const reference = `RFD-${Date.now()}-${Math.random()
        .toString(36)
        .substring(2, 7)
        .toUpperCase()}`;

      let splitHostUser: User | null = null;
      if (session.split_recipient_email) {
        const candidate = await manager.findOne(User, {
          where: { email: session.split_recipient_email.toLowerCase() },
        });
        if (
          candidate &&
          candidate.id !== session.payer_id &&
          candidate.id !== merchant.owner_id
        ) {
          splitHostUser = candidate;
        }
      }

      const userIds = splitHostUser
        ? [splitHostUser.id, merchant.owner_id, session.payer_id]
        : [merchant.owner_id, session.payer_id];

      const accounts = await manager.find(Account, {
        where: {
          user_id: In(userIds),
          currency,
          type: AccountTypes.SAVING,
        },
        order: { id: "ASC" },
        lock: { mode: "pessimistic_write" },
      });

      const payerAccount = accounts.find((a) => a.user_id === session.payer_id);
      const platformAccount = accounts.find((a) => a.user_id === merchant.owner_id);
      const hostAccount = splitHostUser
        ? accounts.find((a) => a.user_id === splitHostUser.id)
        : undefined;

      if (!payerAccount || !platformAccount || (splitHostUser && !hostAccount)) {
        throw new BadRequestException("Required settlement wallets were not found.");
      }

      const payerOpening = Math.round(Number(payerAccount.balance) * 100);
      const platformOpening = Math.round(Number(platformAccount.balance) * 100);

      if (splitHostUser && hostAccount) {
        const bps = Math.min(10000, Math.max(0, Number(session.platform_fee_bps ?? 1500)));
        const feeMinor = Math.round((totalMinor * bps) / 10000);
        const hostMinor = totalMinor - feeMinor;
        const hostOpening = Math.round(Number(hostAccount.balance) * 100);

        if (hostOpening < hostMinor) {
          throw new BadRequestException(
            `Insufficient balance: ${hostAccount.account_name} has ${currency} ${(
              hostOpening / 100
            ).toFixed(2)}, but ${currency} ${(hostMinor / 100).toFixed(
              2
            )} is required to refund.`
          );
        }
        if (platformOpening < feeMinor) {
          throw new BadRequestException(
            `Insufficient balance: ${platformAccount.account_name} has ${currency} ${(
              platformOpening / 100
            ).toFixed(2)}, but ${currency} ${(feeMinor / 100).toFixed(
              2
            )} is required to refund.`
          );
        }

        hostAccount.balance = (hostOpening - hostMinor) / 100;
        platformAccount.balance = (platformOpening - feeMinor) / 100;
        payerAccount.balance = (payerOpening + totalMinor) / 100;
        await manager.save(Account, [hostAccount, platformAccount, payerAccount]);

        await manager.update(
          WalletSettlementHold,
          { checkout_session_id: session.id, released: false },
          { released: true }
        );

        const reasonNote = reason ? ` (${reason})` : "";
        await manager.save(Transactions, [
          {
            currency,
            status: TransactionStatus.SUCCESSFUL,
            payment_ref: reference,
            ini_reference: session.id,
            account_number: payerAccount.account_number,
            type: TransactionTypes.REVERSAL,
            opening_balance: payerOpening / 100,
            closing_balance: Number(payerAccount.balance),
            amount: totalMajor,
            initiator_name: hostAccount.account_name,
            initiator_accountNumber: hostAccount.account_number,
            recipient_name: payerAccount.account_name,
            recipient_accountNumber: payerAccount.account_number,
            narration: `Admin Refund: ${session.description}${reasonNote}`.slice(0, 180),
            description: `Refunded ${currency} ${totalMajor.toFixed(2)} for order ${session.merchant_order_id} (Admin #${adminId})`.slice(0, 240),
          },
          {
            currency,
            status: TransactionStatus.SUCCESSFUL,
            payment_ref: `${reference}-host`,
            ini_reference: session.id,
            account_number: hostAccount.account_number,
            type: TransactionTypes.REVERSAL,
            opening_balance: hostOpening / 100,
            closing_balance: Number(hostAccount.balance),
            amount: -(hostMinor / 100),
            initiator_name: hostAccount.account_name,
            initiator_accountNumber: hostAccount.account_number,
            recipient_name: payerAccount.account_name,
            recipient_accountNumber: payerAccount.account_number,
            narration: `Admin Refund Debit (Host): ${session.description}${reasonNote}`.slice(0, 180),
            description: `Host share reversed for order ${session.merchant_order_id} (Admin #${adminId})`.slice(0, 240),
          },
          {
            currency,
            status: TransactionStatus.SUCCESSFUL,
            payment_ref: `${reference}-fee`,
            ini_reference: session.id,
            account_number: platformAccount.account_number,
            type: TransactionTypes.REVERSAL,
            opening_balance: platformOpening / 100,
            closing_balance: Number(platformAccount.balance),
            amount: -(feeMinor / 100),
            initiator_name: platformAccount.account_name,
            initiator_accountNumber: platformAccount.account_number,
            recipient_name: payerAccount.account_name,
            recipient_accountNumber: payerAccount.account_number,
            narration: `Admin Refund Debit (Fee): ${session.description}${reasonNote}`.slice(0, 180),
            description: `Platform fee reversed for order ${session.merchant_order_id} (Admin #${adminId})`.slice(0, 240),
          },
        ] as Transactions[]);
      } else {
        if (platformOpening < totalMinor) {
          throw new BadRequestException(
            `Insufficient balance: ${platformAccount.account_name} has ${currency} ${(
              platformOpening / 100
            ).toFixed(2)}, but ${currency} ${totalMajor.toFixed(
              2
            )} is required to refund.`
          );
        }

        platformAccount.balance = (platformOpening - totalMinor) / 100;
        payerAccount.balance = (payerOpening + totalMinor) / 100;
        await manager.save(Account, [platformAccount, payerAccount]);

        const reasonNote = reason ? ` (${reason})` : "";
        await manager.save(Transactions, [
          {
            currency,
            status: TransactionStatus.SUCCESSFUL,
            payment_ref: reference,
            ini_reference: session.id,
            account_number: platformAccount.account_number,
            type: TransactionTypes.REVERSAL,
            opening_balance: platformOpening / 100,
            closing_balance: Number(platformAccount.balance),
            amount: -totalMajor,
            initiator_name: platformAccount.account_name,
            initiator_accountNumber: platformAccount.account_number,
            recipient_name: payerAccount.account_name,
            recipient_accountNumber: payerAccount.account_number,
            narration: `Admin Refund: ${session.description}${reasonNote}`.slice(0, 180),
            description: `Debited ${currency} ${totalMajor.toFixed(2)} for refund (Admin #${adminId})`.slice(0, 240),
          },
          {
            currency,
            status: TransactionStatus.SUCCESSFUL,
            payment_ref: reference,
            ini_reference: session.id,
            account_number: payerAccount.account_number,
            type: TransactionTypes.REVERSAL,
            opening_balance: payerOpening / 100,
            closing_balance: Number(payerAccount.balance),
            amount: totalMajor,
            initiator_name: platformAccount.account_name,
            initiator_accountNumber: platformAccount.account_number,
            recipient_name: payerAccount.account_name,
            recipient_accountNumber: payerAccount.account_number,
            narration: `Admin Refund Received: ${session.description}${reasonNote}`.slice(0, 180),
            description: `Credited ${currency} ${totalMajor.toFixed(2)} refund for order ${session.merchant_order_id}`.slice(0, 240),
          },
        ] as Transactions[]);
      }

      session.status = "refunded";
      await manager.save(session);

      if (merchant.webhook_url) {
        await manager.insert(CheckoutEvent, {
          id: randomUUID(),
          merchant_slug: merchant.slug,
          payload: {
            id: randomUUID(),
            type: "checkout.refunded",
            data: {
              id: session.id,
              merchant_slug: session.merchant_slug,
              merchant_order_id: session.merchant_order_id,
              status: "refunded",
              paid_currency: session.paid_currency,
              paid_amount_minor: session.paid_amount_minor,
              payment_reference: session.payment_reference,
            },
          },
          attempts: 0,
          next_attempt_at: new Date(),
        });
      }

      return {
        success: true,
        message: `Refunded ${currency} ${totalMajor.toFixed(2)} to ${payerAccount.account_name}.`,
        reference,
        currency,
        amount: totalMajor,
        debited_from: {
          name: (hostAccount || platformAccount).account_name,
          account_number: (hostAccount || platformAccount).account_number,
          new_balance: Number((hostAccount || platformAccount).balance),
        },
        credited_to: {
          name: payerAccount.account_name,
          account_number: payerAccount.account_number,
          new_balance: Number(payerAccount.balance),
        },
      };
    });
  }
}
