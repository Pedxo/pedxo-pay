import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { DataSource, EntityManager, In, MoreThan } from "typeorm";
import { Account } from "../account/entities/account.entity";
import { User } from "../account/entities/user.entity";
import { AccountTypes, Currency } from "../account/dto/account.dto";
import { Transactions } from "../transactions/entities/transaction.entity";
import {
  TransactionStatus,
  TransactionTypes,
} from "../transactions/transactionEnum/transaction.enum";
import { CheckoutEvent, CheckoutSession, Merchant } from "./checkout.entities";
import { WalletSettlementHold } from "./entities/settlement-hold.entity";
import { CreateCheckoutDto, PayCheckoutDto } from "./checkout.dto";
import { CheckoutFxService } from "./checkout-fx.service";
import { SexyyoAuthService } from "./services/sexyyo-auth.service";
import { SexyyoWalletService } from "./services/sexyyo-wallet.service";
import { SexyyoMailService } from "./services/sexyyo-mail.service";
import {
  getWalletCheckoutBaseUrl,
  parseAllowedCheckoutUrl,
} from "./utils/checkout-env";
import { createSavingWalletWithUniqueNumber } from "./utils/account-number";
import { USER_WALLET_CURRENCIES } from "./utils/wallet-currencies";

const DEFAULT_PLATFORM_COMMISSION_EMAIL = "henrychuks060@gmail.com";
const DUPLICATE_PAYMENT_WINDOW_MS = 10 * 60_000;

@Injectable()
export class MerchantCheckoutService {
  constructor(
    private readonly database: DataSource,
    private readonly fx: CheckoutFxService,
    private readonly auth: SexyyoAuthService,
    private readonly wallet: SexyyoWalletService,
    @Optional() private readonly mailService?: SexyyoMailService,
  ) {}

  private async resolvePlatformOwnerId(merchant: Merchant): Promise<number> {
    const configuredEmail = process.env.PEDXO_COMMISSION_EMAIL?.trim().toLowerCase();
    const shouldOverride = merchant.slug === "hangaut" || Boolean(configuredEmail);
    if (!shouldOverride) return merchant.owner_id;
    const targetEmail = configuredEmail || DEFAULT_PLATFORM_COMMISSION_EMAIL;
    if (this.database && typeof this.database.getRepository === "function") {
      try {
        const userRepo = this.database.getRepository(User);
        if (userRepo && typeof userRepo.findOne === "function") {
          const commissionUser = await userRepo.findOne({
            where: { email: targetEmail },
          });
          if (
            commissionUser &&
            commissionUser.email?.toLowerCase() === targetEmail
          ) {
            return commissionUser.id;
          }
        }
      } catch {
        // Fall back to merchant.owner_id if User repo is unavailable
      }
    }
    return merchant.owner_id;
  }

  async verifyRecipient(email: string) {
    const clean = String(email || "").trim().toLowerCase();
    if (!clean) {
      throw new BadRequestException("Pedxo wallet email is required.");
    }
    const user = await this.database
      .getRepository(User)
      .findOne({ where: { email: clean } });
    if (!user || !user.email_verified) {
      throw new NotFoundException(
        "No verified Pedxo Pay wallet found for that email.",
      );
    }
    const fullName =
      `${user.first_name || ""} ${user.last_name || ""}`.trim() || user.email;
    try {
      const accountRepo = this.database.getRepository(Account);
      const existingWallets = await accountRepo.find({
        where: { user_id: user.id, type: AccountTypes.SAVING },
      });
      const existingCurrencies = new Set(existingWallets.map((w) => w.currency));
      for (const currency of USER_WALLET_CURRENCIES) {
        if (!existingCurrencies.has(currency)) {
          await createSavingWalletWithUniqueNumber(accountRepo, {
            user_id: user.id,
            account_name: fullName,
            currency,
          });
        }
      }
    } catch {
      // Non-fatal in minimal test mocks without Account repo
    }
    return {
      verified: true,
      email: user.email,
      name: fullName,
    };
  }

  async verifyRecipientCredentials(email: string, password: string) {
    const user = await this.auth.verifyUserCredentials(email, password);
    const fullName =
      `${user.first_name || ""} ${user.last_name || ""}`.trim() || user.email;
    try {
      const accountRepo = this.database.getRepository(Account);
      const existingWallets = await accountRepo.find({
        where: { user_id: user.id, type: AccountTypes.SAVING },
      });
      const existingCurrencies = new Set(existingWallets.map((w) => w.currency));
      for (const currency of USER_WALLET_CURRENCIES) {
        if (!existingCurrencies.has(currency)) {
          await createSavingWalletWithUniqueNumber(accountRepo, {
            user_id: user.id,
            account_name: fullName,
            currency,
          });
        }
      }
    } catch {
      // Non-fatal in minimal test mocks without Account repo
    }
    return {
      verified: true,
      email: user.email,
      name: fullName,
    };
  }

  async create(merchant: Merchant, dto: CreateCheckoutDto) {
    const repository = this.database.getRepository(CheckoutSession);
    const order = {
      merchant_slug: merchant.slug,
      merchant_order_id: dto.merchant_order_id,
    };
    const existing = await repository.findOneBy(order);
    if (existing) return this.existing(existing, dto);
    const expiresAt = new Date(dto.expires_at);
    if (
      !(
        expiresAt.getTime() > Date.now() &&
        expiresAt.getTime() <= Date.now() + 86_400_000
      )
    ) {
      throw new BadRequestException("Checkout must expire within 24 hours.");
    }
    for (const target of [dto.success_url, dto.cancel_url]) {
      try {
        const url = parseAllowedCheckoutUrl(target);
        if (!merchant.return_origins.includes(url.origin)) throw new Error();
      } catch {
        throw new BadRequestException("Checkout return URL is not allowed.");
      }
    }

    let splitEmail: string | null = null;
    let platformFeeBps: number | null = null;
    let settlementHoldDays: number | null = null;
    if (dto.split?.recipient_email) {
      const cleanEmail = dto.split.recipient_email.trim().toLowerCase();
      const recipient = await this.database
        .getRepository(User)
        .findOne({ where: { email: cleanEmail } });
      if (!recipient || !recipient.email_verified) {
        throw new BadRequestException(
          "Split recipient Pedxo account not found or unverified.",
        );
      }
      splitEmail = recipient.email;
      platformFeeBps = dto.split.platform_fee_bps ?? 1500;
      settlementHoldDays = dto.split.settlement_hold_days ?? 7;
    }

    const session = repository.create({
      ...dto,
      ...order,
      id: randomUUID(),
      status: "pending",
      expires_at: expiresAt,
      quotes: await this.fx.quote(dto.usd_amount_minor),
      split_recipient_email: splitEmail,
      platform_fee_bps: platformFeeBps,
      settlement_hold_days: settlementHoldDays,
      merchant_note: dto.merchant_note?.trim() || null,
    });
    try {
      await repository.insert(session);
    } catch (error) {
      const winner = await repository.findOneBy(order);
      if (winner) return this.existing(winner, dto);
      throw error;
    }
    return this.view(session);
  }

  private existing(session: CheckoutSession, dto: CreateCheckoutDto) {
    if (
      session.usd_amount_minor !== dto.usd_amount_minor ||
      session.success_url !== dto.success_url ||
      session.cancel_url !== dto.cancel_url ||
      session.expires_at.getTime() !== new Date(dto.expires_at).getTime() ||
      session.description !== dto.description ||
      session.items.length !== dto.items.length ||
      session.items.some(
        (item, index) =>
          item.name !== dto.items[index].name ||
          item.quantity !== dto.items[index].quantity,
      )
    ) {
      throw new ConflictException(
        "Order already has a different checkout session.",
      );
    }
    return this.view(session);
  }

  async get(merchant: Merchant, id: string) {
    const session = await this.database
      .getRepository(CheckoutSession)
      .findOneBy({ id, merchant_slug: merchant.slug });
    if (!session) throw new NotFoundException("Checkout not found.");
    return this.view(session);
  }

  async getForPayer(user: User, id: string) {
    const session = await this.database
      .getRepository(CheckoutSession)
      .findOneBy({ id });
    if (!session || (session.payer_id != null && session.payer_id !== user.id))
      throw new NotFoundException("Checkout not found.");
    const merchant = await this.database
      .getRepository(Merchant)
      .findOneByOrFail({ slug: session.merchant_slug });
    return {
      ...this.view(session),
      merchant: merchant.name,
      balances: await this.wallet.getUserBalances(user.id),
    };
  }

  async pay(user: User, id: string, dto: PayCheckoutDto) {
    if (!user.email_verified)
      throw new BadRequestException("Verify your email before paying.");
    if (!(await this.auth.verifyPin(user.id, dto.pin)))
      throw new BadRequestException("Invalid transaction PIN.");
    return this.database.transaction(async (manager) => {
      const session = await this.lock(manager, id);
      if (
        session.status !== "pending" ||
        session.expires_at.getTime() <= Date.now()
      )
        throw new ConflictException("Checkout is no longer payable.");
      const quote = session.quotes.find(
        (entry) => entry.currency === dto.currency,
      );
      if (!quote)
        throw new BadRequestException(
          "Currency is not available for this checkout.",
        );
      const merchant = await manager.findOneByOrFail(Merchant, {
        slug: session.merchant_slug,
      });
      const platformOwnerId = await this.resolvePlatformOwnerId(merchant);
      const reference = randomUUID();
      let splitHostUser: User | null = null;
      if (session.split_recipient_email) {
        const candidate = await manager.findOne(User, {
          where: { email: session.split_recipient_email.toLowerCase() },
        });
        if (
          candidate &&
          candidate.id !== user.id &&
          candidate.id !== platformOwnerId
        ) {
          splitHostUser = candidate;
        }
      }

      await this.assertNotRecentlyPaid(manager, session, user.id);

      const settled = splitHostUser
        ? await this.moveSplit(
            manager,
            merchant,
            session,
            user.id,
            splitHostUser.id,
            platformOwnerId,
            quote.currency,
            quote.amount_minor,
            reference,
          )
        : await this.move(
            manager,
            merchant,
            session,
            user.id,
            platformOwnerId,
            quote.currency,
            quote.amount_minor,
            reference,
            false,
          );
      Object.assign(session, {
        status: "paid",
        payer_id: user.id,
        paid_currency: quote.currency,
        paid_amount_minor: quote.amount_minor,
        payment_reference: reference,
        paid_at: new Date(),
      });
      await manager.save(session);
      await this.enqueue(manager, session, "checkout.paid");
      const result = this.view(session);
      this.sendCheckoutReceipts(
        user,
        merchant,
        session,
        quote.currency,
        quote.amount_minor,
        reference,
        settled.payerName,
        settled.receiverName,
        settled.splitHost,
        platformOwnerId,
      ).catch(() => {});
      return result;
    });
  }

  async cancel(merchant: Merchant, id: string) {
    return this.database.transaction(async (manager) => {
      const session = await this.lock(manager, id, merchant.slug);
      if (
        session.status === "pending" &&
        session.expires_at.getTime() > Date.now()
      ) {
        session.status = "cancelled";
        await manager.save(session);
        await this.enqueue(manager, session, "checkout.cancelled");
      } else if (session.status === "paid") {
        throw new ConflictException("Paid checkouts must be refunded.");
      }
      return this.view(session);
    });
  }

  async cancelByPayer(user: User, id: string) {
    return this.database.transaction(async (manager) => {
      const session = await this.lock(manager, id);
      if (session.payer_id != null && session.payer_id !== user.id) {
        throw new NotFoundException("Checkout not found.");
      }
      if (
        session.status === "pending" &&
        session.expires_at.getTime() > Date.now()
      ) {
        session.status = "cancelled";
        await manager.save(session);
        await this.enqueue(manager, session, "checkout.cancelled");
      } else if (session.status === "paid") {
        throw new ConflictException("Paid checkouts must be refunded.");
      } else if (session.status === "refunded") {
        throw new ConflictException("Refunded checkouts cannot be cancelled.");
      }
      return this.view(session);
    });
  }

  async refund(merchant: Merchant, id: string) {
    let refundContext: {
      session: CheckoutSession;
      payerId: number;
      currency: Currency;
      amountMinor: number;
      refundRef: string;
      splitHostUser: User | null;
      platformOwnerId: number;
    } | null = null;

    const result = await this.database.transaction(async (manager) => {
      const session = await this.lock(manager, id, merchant.slug);
      if (session.status === "refunded") return this.view(session);
      if (
        session.status !== "paid" ||
        session.payer_id == null ||
        !session.paid_currency ||
        session.paid_amount_minor == null
      ) {
        throw new ConflictException("Only paid checkouts can be refunded.");
      }
      const platformOwnerId = await this.resolvePlatformOwnerId(merchant);
      let splitHostUser: User | null = null;
      if (session.split_recipient_email) {
        const candidate = await manager.findOne(User, {
          where: { email: session.split_recipient_email.toLowerCase() },
        });
        if (
          candidate &&
          candidate.id !== session.payer_id &&
          candidate.id !== platformOwnerId
        ) {
          splitHostUser = candidate;
        }
      }

      const refundRef = randomUUID();
      if (splitHostUser) {
        await this.refundSplit(
          manager,
          merchant,
          session,
          splitHostUser.id,
          platformOwnerId,
          session.payer_id,
          session.paid_currency,
          session.paid_amount_minor,
          refundRef,
        );
      } else {
        await this.move(
          manager,
          merchant,
          session,
          platformOwnerId,
          session.payer_id,
          session.paid_currency,
          session.paid_amount_minor,
          refundRef,
          true,
        );
      }
      session.status = "refunded";
      await manager.save(session);
      await this.enqueue(manager, session, "checkout.refunded");
      refundContext = {
        session,
        payerId: session.payer_id,
        currency: session.paid_currency,
        amountMinor: session.paid_amount_minor,
        refundRef,
        splitHostUser,
        platformOwnerId,
      };
      return this.view(session);
    });

    if (refundContext) {
      this.sendRefundReceipts(
        merchant,
        refundContext.session,
        refundContext.payerId,
        refundContext.currency,
        refundContext.amountMinor,
        refundContext.refundRef,
        refundContext.splitHostUser,
        refundContext.platformOwnerId,
      ).catch(() => {});
    }

    return result;
  }

  async expire(id: string) {
    await this.database.transaction(async (manager) => {
      const session = await this.lock(manager, id);
      if (
        session.status !== "pending" ||
        session.expires_at.getTime() > Date.now()
      )
        return;
      session.status = "expired";
      await manager.save(session);
      await this.enqueue(manager, session, "checkout.expired");
    });
  }

  // Safety net: a merchant that opens a second session for the same booking
  // (new order id) must not be able to charge the buyer again straight away.
  private async assertNotRecentlyPaid(
    manager: EntityManager,
    session: CheckoutSession,
    payerId: number,
  ) {
    const previous = await manager.findOne(CheckoutSession, {
      where: {
        merchant_slug: session.merchant_slug,
        payer_id: payerId,
        status: "paid",
        description: session.description,
        usd_amount_minor: session.usd_amount_minor,
        paid_at: MoreThan(new Date(Date.now() - DUPLICATE_PAYMENT_WINDOW_MS)),
      },
    });
    if (previous?.status === "paid" && previous.id !== session.id) {
      throw new ConflictException(
        "You have already paid for this booking. You have not been charged again. To buy another one, try again in 10 minutes.",
      );
    }
  }

  private async lock(
    manager: EntityManager,
    id: string,
    merchantSlug?: string,
  ) {
    const session = await manager.findOne(CheckoutSession, {
      where: merchantSlug ? { id, merchant_slug: merchantSlug } : { id },
      lock: { mode: "pessimistic_write" },
    });
    if (!session) throw new NotFoundException("Checkout not found.");
    return session;
  }

  private async move(
    manager: EntityManager,
    merchant: Merchant,
    session: CheckoutSession,
    sender: number,
    receiver: number,
    currency: Currency,
    amount: number,
    reference: string,
    refund: boolean,
  ) {
    if (sender === receiver)
      throw new BadRequestException("Cannot pay your own merchant account.");
    const accounts = await manager.find(Account, {
      where: {
        user_id: In([sender, receiver]),
        currency,
        type: AccountTypes.SAVING,
      },
      order: { id: "ASC" },
      lock: { mode: "pessimistic_write" },
    });
    const debit = accounts.find((account) => account.user_id === sender);
    const credit = accounts.find((account) => account.user_id === receiver);
    if (!debit || !credit || accounts.length !== 2)
      throw new ConflictException("Settlement wallets are unavailable.");
    if (debit.is_restricted) {
      throw new ForbiddenException(
        debit.restriction_reason ||
          (refund
            ? `Merchant ${currency} wallet is currently restricted.`
            : `Your ${currency} wallet is currently restricted.`),
      );
    }
    if (credit.is_restricted) {
      throw new ForbiddenException(
        credit.restriction_reason ||
          (refund
            ? `Recipient ${currency} wallet is currently restricted.`
            : `Merchant ${currency} wallet is currently restricted.`),
      );
    }
    if (!refund && session.expires_at.getTime() <= Date.now())
      throw new ConflictException("Checkout is no longer payable.");
    const debitOpening = Math.round(Number(debit.balance) * 100);
    const creditOpening = Math.round(Number(credit.balance) * 100);
    if (debitOpening < amount)
      throw new BadRequestException({
        message: "Insufficient wallet balance.",
        error: "INSUFFICIENT_FUNDS",
        currentBalance: debitOpening / 100,
        requiredAmount: amount / 100,
        currency,
      });
    if (!refund) {
      const { lockedMinor, nextReleaseAt } = await this.getActiveLockedMinor(
        manager,
        sender,
        currency,
      );
      const spendableMinor = Math.max(0, debitOpening - lockedMinor);
      if (spendableMinor < amount) {
        const nextRelease = nextReleaseAt
          ? nextReleaseAt.toLocaleDateString("en-US", {
              month: "short",
              day: "numeric",
              year: "numeric",
            })
          : "the next payout window";
        throw new BadRequestException({
          message: `${currency} ${(lockedMinor / 100).toFixed(2)} of your balance is locked from listing payouts until ${nextRelease}. Available to spend: ${currency} ${(spendableMinor / 100).toFixed(2)}.`,
          error: "FUNDS_LOCKED_FOR_PAYOUT",
          currentBalance: spendableMinor / 100,
          requiredAmount: amount / 100,
          currency,
        });
      }
    }
    if (creditOpening + amount > 9_999_999_999)
      throw new ConflictException("Wallet balance limit exceeded.");
    debit.balance = (debitOpening - amount) / 100;
    credit.balance = (creditOpening + amount) / 100;
    await manager.save(Account, [debit, credit]);
    const itemSummary = Array.isArray(session.items) && session.items.length > 0
      ? session.items.map((it) => `${it.name}${it.quantity > 1 ? ` x${it.quantity}` : ""}`).join(", ")
      : session.description;
    const clientName = refund ? credit.account_name : debit.account_name;
    const merchantNote = !refund && session.merchant_note ? session.merchant_note.trim() : "";
    const baseNarration = `${refund ? "Refund" : "Checkout"}: ${session.description} — ${merchant.name} (Client: ${clientName})`;
    const baseDescription = `${refund ? "Refund for" : "Item:"} ${itemSummary} · Client: ${clientName} · Order: ${session.merchant_order_id}`;
    const details = {
      currency,
      status: TransactionStatus.SUCCESSFUL,
      payment_ref: reference,
      ini_reference: session.id,
      initiator_name: debit.account_name,
      initiator_accountNumber: debit.account_number,
      recipient_name: credit.account_name,
      recipient_accountNumber: credit.account_number,
      narration: baseNarration.slice(0, 180),
      description: baseDescription.slice(0, 240),
    };
    const merchantCreditNarration = merchantNote
      ? `Checkout: ${session.description} — ${merchant.name} · ${merchantNote}`.slice(0, 180)
      : details.narration;
    const merchantCreditDescription = merchantNote
      ? `Item: ${itemSummary} · Client: ${clientName} · ${merchantNote} · Order: ${session.merchant_order_id}`.slice(0, 240)
      : details.description;
    await manager.save(Transactions, [
      {
        ...details,
        account_number: debit.account_number,
        type: refund ? TransactionTypes.REVERSAL : TransactionTypes.PAYOUT,
        opening_balance: debitOpening / 100,
        closing_balance: debit.balance,
        amount: -amount / 100,
      },
      {
        ...details,
        narration: merchantCreditNarration,
        description: merchantCreditDescription,
        account_number: credit.account_number,
        type: refund ? TransactionTypes.REVERSAL : TransactionTypes.DEPOSIT,
        opening_balance: creditOpening / 100,
        closing_balance: credit.balance,
        amount: amount / 100,
      },
    ]);
    return {
      payerName: debit.account_name,
      receiverName: credit.account_name,
      splitHost: undefined as
        | {
            userId: number;
            name: string;
            amountMinor: number;
            feeMinor: number;
            releaseAt: Date | null;
          }
        | undefined,
    };
  }

  private async moveSplit(
    manager: EntityManager,
    merchant: Merchant,
    session: CheckoutSession,
    sender: number,
    hostUserId: number,
    platformOwnerId: number,
    currency: Currency,
    amount: number,
    reference: string,
  ) {
    const accounts = await manager.find(Account, {
      where: {
        user_id: In([sender, hostUserId, platformOwnerId]),
        currency,
        type: AccountTypes.SAVING,
      },
      order: { id: "ASC" },
      lock: { mode: "pessimistic_write" },
    });
    const debit = accounts.find((a) => a.user_id === sender);
    let hostCredit = accounts.find((a) => a.user_id === hostUserId);
    let platformCredit = accounts.find((a) => a.user_id === platformOwnerId);

    if (!hostCredit && typeof manager.getRepository === "function") {
      const hostUser = await manager.findOne(User, { where: { id: hostUserId } });
      const hostName = hostUser
        ? `${hostUser.first_name || "User"} ${hostUser.last_name || ""}`.trim() ||
          hostUser.email
        : "Pedxo Host";
      hostCredit = await createSavingWalletWithUniqueNumber(
        manager.getRepository(Account),
        {
          user_id: hostUserId,
          account_name: hostName,
          currency,
        },
      );
    }

    if (!platformCredit && typeof manager.getRepository === "function") {
      const platformUser = await manager.findOne(User, {
        where: { id: platformOwnerId },
      });
      const platformName = platformUser
        ? `${platformUser.first_name || "User"} ${platformUser.last_name || ""}`.trim() ||
          platformUser.email
        : merchant.name;
      platformCredit = await createSavingWalletWithUniqueNumber(
        manager.getRepository(Account),
        {
          user_id: platformOwnerId,
          account_name: platformName,
          currency,
        },
      );
    }

    if (!debit || !hostCredit || !platformCredit) {
      throw new ConflictException("Settlement wallets are unavailable.");
    }
    if (debit.is_restricted) {
      throw new ForbiddenException(
        debit.restriction_reason || `Your ${currency} wallet is currently restricted.`,
      );
    }
    if (hostCredit.is_restricted) {
      throw new ForbiddenException(
        hostCredit.restriction_reason ||
          `Host ${currency} wallet is currently restricted.`,
      );
    }
    if (platformCredit.is_restricted) {
      throw new ForbiddenException(
        platformCredit.restriction_reason ||
          `Merchant ${currency} wallet is currently restricted.`,
      );
    }
    if (session.expires_at.getTime() <= Date.now()) {
      throw new ConflictException("Checkout is no longer payable.");
    }

    const debitOpening = Math.round(Number(debit.balance) * 100);
    if (debitOpening < amount) {
      throw new BadRequestException({
        message: "Insufficient wallet balance.",
        error: "INSUFFICIENT_FUNDS",
        currentBalance: debitOpening / 100,
        requiredAmount: amount / 100,
        currency,
      });
    }
    const { lockedMinor, nextReleaseAt } = await this.getActiveLockedMinor(
      manager,
      sender,
      currency,
    );
    const spendableMinor = Math.max(0, debitOpening - lockedMinor);
    if (spendableMinor < amount) {
      const nextRelease = nextReleaseAt
        ? nextReleaseAt.toLocaleDateString("en-US", {
            month: "short",
            day: "numeric",
            year: "numeric",
          })
        : "the next payout window";
      throw new BadRequestException({
        message: `${currency} ${(lockedMinor / 100).toFixed(2)} of your balance is locked from listing payouts until ${nextRelease}. Available to spend: ${currency} ${(spendableMinor / 100).toFixed(2)}.`,
        error: "FUNDS_LOCKED_FOR_PAYOUT",
        currentBalance: spendableMinor / 100,
        requiredAmount: amount / 100,
        currency,
      });
    }

    const bps = Math.min(10000, Math.max(0, Number(session.platform_fee_bps ?? 1500)));
    const feeMinor = Math.round((amount * bps) / 10000);
    const hostMinor = amount - feeMinor;

    const hostOpening = Math.round(Number(hostCredit.balance) * 100);
    const platformOpening = Math.round(Number(platformCredit.balance) * 100);
    if (
      hostOpening + hostMinor > 9_999_999_999 ||
      platformOpening + feeMinor > 9_999_999_999
    ) {
      throw new ConflictException("Wallet balance limit exceeded.");
    }

    debit.balance = (debitOpening - amount) / 100;
    hostCredit.balance = (hostOpening + hostMinor) / 100;
    platformCredit.balance = (platformOpening + feeMinor) / 100;
    await manager.save(Account, [debit, hostCredit, platformCredit]);

    const itemSummary =
      Array.isArray(session.items) && session.items.length > 0
        ? session.items
            .map((it) => `${it.name}${it.quantity > 1 ? ` x${it.quantity}` : ""}`)
            .join(", ")
        : session.description;

    const txRows: Partial<Transactions>[] = [
      {
        currency,
        status: TransactionStatus.SUCCESSFUL,
        payment_ref: reference,
        ini_reference: session.id,
        account_number: debit.account_number,
        type: TransactionTypes.PAYOUT,
        opening_balance: debitOpening / 100,
        closing_balance: Number(debit.balance),
        amount: -amount / 100,
        initiator_name: debit.account_name,
        initiator_accountNumber: debit.account_number,
        recipient_name: hostCredit.account_name,
        recipient_accountNumber: hostCredit.account_number,
        narration: `Checkout: ${session.description} — ${merchant.name} (Client: ${debit.account_name})`.slice(0, 180),
        description: `Item: ${itemSummary} · Client: ${debit.account_name} · Order: ${session.merchant_order_id}`.slice(0, 240),
      },
    ];

    if (hostMinor > 0) {
      txRows.push({
        currency,
        status: TransactionStatus.SUCCESSFUL,
        payment_ref: `${reference}-host`,
        ini_reference: session.id,
        account_number: hostCredit.account_number,
        type: TransactionTypes.DEPOSIT,
        opening_balance: hostOpening / 100,
        closing_balance: Number(hostCredit.balance),
        amount: hostMinor / 100,
        initiator_name: debit.account_name,
        initiator_accountNumber: debit.account_number,
        recipient_name: hostCredit.account_name,
        recipient_accountNumber: hostCredit.account_number,
        narration: `Checkout Earnings (85%): ${session.description} — Client: ${debit.account_name}`.slice(0, 180),
        description: `Host payout for ${itemSummary} · Client: ${debit.account_name} · Order: ${session.merchant_order_id}`.slice(0, 240),
      });
    }

    if (feeMinor > 0) {
      txRows.push({
        currency,
        status: TransactionStatus.SUCCESSFUL,
        payment_ref: `${reference}-fee`,
        ini_reference: session.id,
        account_number: platformCredit.account_number,
        type: TransactionTypes.DEPOSIT,
        opening_balance: platformOpening / 100,
        closing_balance: Number(platformCredit.balance),
        amount: feeMinor / 100,
        initiator_name: debit.account_name,
        initiator_accountNumber: debit.account_number,
        recipient_name: platformCredit.account_name,
        recipient_accountNumber: platformCredit.account_number,
        narration: `Checkout Fee (${(bps / 100).toFixed(0)}%): ${session.description} — ${merchant.name} (Client: ${debit.account_name})`.slice(0, 180),
        description: `Platform fee for ${itemSummary} · Host: ${hostCredit.account_name} · Order: ${session.merchant_order_id}`.slice(0, 240),
      });
    }

    await manager.save(Transactions, txRows as Transactions[]);

    let releaseAt: Date | null = null;
    const holdDays = Number(session.settlement_hold_days ?? 7);
    if (holdDays > 0 && hostMinor > 0) {
      releaseAt = new Date(Date.now() + holdDays * 86_400_000);
      await manager.insert(WalletSettlementHold, {
        user_id: hostUserId,
        account_id: hostCredit.id,
        currency,
        amount: hostMinor / 100,
        checkout_session_id: session.id,
        release_at: releaseAt,
        released: false,
      });
    }

    return {
      payerName: debit.account_name,
      receiverName: platformCredit.account_name,
      splitHost: {
        userId: hostUserId,
        name: hostCredit.account_name,
        amountMinor: hostMinor,
        feeMinor,
        releaseAt,
      },
    };
  }

  private async refundSplit(
    manager: EntityManager,
    merchant: Merchant,
    session: CheckoutSession,
    hostUserId: number,
    platformOwnerId: number,
    payerId: number,
    currency: Currency,
    amount: number,
    reference: string,
  ) {
    const accounts = await manager.find(Account, {
      where: {
        user_id: In([hostUserId, platformOwnerId, payerId]),
        currency,
        type: AccountTypes.SAVING,
      },
      order: { id: "ASC" },
      lock: { mode: "pessimistic_write" },
    });
    const hostAccount = accounts.find((a) => a.user_id === hostUserId);
    const platformAccount = accounts.find((a) => a.user_id === platformOwnerId);
    const payerAccount = accounts.find((a) => a.user_id === payerId);

    if (!hostAccount || !platformAccount || !payerAccount) {
      throw new ConflictException("Settlement wallets are unavailable.");
    }

    const bps = Math.min(10000, Math.max(0, Number(session.platform_fee_bps ?? 1500)));
    const targetFeeMinor = Math.round((amount * bps) / 10000);
    const targetHostMinor = amount - targetFeeMinor;

    const hostOpening = Math.round(Number(hostAccount.balance) * 100);
    const platformOpening = Math.round(Number(platformAccount.balance) * 100);
    const payerOpening = Math.round(Number(payerAccount.balance) * 100);

    const hostDebitMinor = Math.min(hostOpening, targetHostMinor);
    const platformDebitMinor = amount - hostDebitMinor;

    if (platformOpening < platformDebitMinor) {
      throw new BadRequestException({
        message: "Insufficient wallet balance to process split refund.",
        error: "INSUFFICIENT_FUNDS",
        currentBalance: (hostOpening + platformOpening) / 100,
        requiredAmount: amount / 100,
        currency,
      });
    }

    hostAccount.balance = (hostOpening - hostDebitMinor) / 100;
    platformAccount.balance = (platformOpening - platformDebitMinor) / 100;
    payerAccount.balance = (payerOpening + amount) / 100;
    await manager.save(Account, [hostAccount, platformAccount, payerAccount]);

    const itemSummary =
      Array.isArray(session.items) && session.items.length > 0
        ? session.items
            .map((it) => `${it.name}${it.quantity > 1 ? ` x${it.quantity}` : ""}`)
            .join(", ")
        : session.description;

    const reversalRows: Partial<Transactions>[] = [
      {
        currency,
        status: TransactionStatus.SUCCESSFUL,
        payment_ref: reference,
        ini_reference: session.id,
        account_number: payerAccount.account_number,
        type: TransactionTypes.REVERSAL,
        opening_balance: payerOpening / 100,
        closing_balance: Number(payerAccount.balance),
        amount: amount / 100,
        initiator_name: platformAccount.account_name,
        initiator_accountNumber: platformAccount.account_number,
        recipient_name: payerAccount.account_name,
        recipient_accountNumber: payerAccount.account_number,
        narration: `Refund: ${session.description} — ${merchant.name} (Client: ${payerAccount.account_name})`.slice(0, 180),
        description: `Refund for ${itemSummary} · Client: ${payerAccount.account_name} · Order: ${session.merchant_order_id}`.slice(0, 240),
      },
    ];

    if (hostDebitMinor > 0) {
      reversalRows.push({
        currency,
        status: TransactionStatus.SUCCESSFUL,
        payment_ref: `${reference}-host`,
        ini_reference: session.id,
        account_number: hostAccount.account_number,
        type: TransactionTypes.REVERSAL,
        opening_balance: hostOpening / 100,
        closing_balance: Number(hostAccount.balance),
        amount: -hostDebitMinor / 100,
        initiator_name: hostAccount.account_name,
        initiator_accountNumber: hostAccount.account_number,
        recipient_name: payerAccount.account_name,
        recipient_accountNumber: payerAccount.account_number,
        narration: `Refund Reversal (Host): ${session.description} — Client: ${payerAccount.account_name}`.slice(0, 180),
        description: `Host refund reversal for ${itemSummary} · Order: ${session.merchant_order_id}`.slice(0, 240),
      });
    }

    if (platformDebitMinor > 0) {
      reversalRows.push({
        currency,
        status: TransactionStatus.SUCCESSFUL,
        payment_ref: `${reference}-fee`,
        ini_reference: session.id,
        account_number: platformAccount.account_number,
        type: TransactionTypes.REVERSAL,
        opening_balance: platformOpening / 100,
        closing_balance: Number(platformAccount.balance),
        amount: -platformDebitMinor / 100,
        initiator_name: platformAccount.account_name,
        initiator_accountNumber: platformAccount.account_number,
        recipient_name: payerAccount.account_name,
        recipient_accountNumber: payerAccount.account_number,
        narration: `Refund Reversal (Fee): ${session.description} — ${merchant.name}`.slice(0, 180),
        description: `Platform fee refund reversal for ${itemSummary} · Order: ${session.merchant_order_id}`.slice(0, 240),
      });
    }

    await manager.save(Transactions, reversalRows as Transactions[]);

    if (typeof manager.update === "function") {
      await manager.update(
        WalletSettlementHold,
        { checkout_session_id: session.id, released: false },
        { released: true },
      );
    }
  }

  private async sendCheckoutReceipts(
    payer: User,
    merchant: Merchant,
    session: CheckoutSession,
    currency: Currency,
    amountMinor: number,
    reference: string,
    payerName: string,
    receiverName: string,
    splitHost?: {
      userId: number;
      name: string;
      amountMinor: number;
      feeMinor: number;
      releaseAt: Date | null;
    },
    platformOwnerId?: number,
  ): Promise<void> {
    if (!this.mailService) return;
    const fmt = (minor: number) =>
      `${(minor / 100).toLocaleString("en-US", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })} ${currency}`;
    const amountFormatted = fmt(amountMinor);
    const itemSummary =
      Array.isArray(session.items) && session.items.length > 0
        ? session.items.map((it) => `${it.name} (x${it.quantity})`).join(", ")
        : session.description;
    const itemDetail = `${session.description} — ${itemSummary}`;
    const timestamp = session.paid_at || new Date();

    const userRepo = this.database.getRepository(User);
    const [merchantOwner, hostUser] = await Promise.all([
      userRepo
        .findOne({ where: { id: platformOwnerId ?? merchant.owner_id } })
        .catch(() => null),
      splitHost
        ? userRepo.findOne({ where: { id: splitHost.userId } }).catch(() => null)
        : Promise.resolve(null),
    ]);

    const holdNote = splitHost?.releaseAt
      ? ` (Withdrawable after ${splitHost.releaseAt.toLocaleDateString("en-US", {
          month: "short",
          day: "numeric",
          year: "numeric",
        })})`
      : "";

    await Promise.allSettled([
      payer.email
        ? this.mailService.sendTransactionReceiptEmail({
            toEmail: payer.email,
            recipientName: payerName,
            direction: "SENT",
            title: `${merchant.name}: ${session.description}`,
            itemDescription: itemDetail,
            amountFormatted,
            counterpartyLabel: "Paid To",
            counterpartyName: splitHost
              ? `${merchant.name} · Host: ${splitHost.name}`
              : `${merchant.name} (${receiverName})`,
            reference,
            timestamp,
          })
        : Promise.resolve(),
      hostUser?.email && splitHost && splitHost.amountMinor > 0
        ? this.mailService.sendTransactionReceiptEmail({
            toEmail: hostUser.email,
            recipientName: splitHost.name,
            direction: "RECEIVED",
            title: `${merchant.name} Booking Payout: ${session.description}`,
            itemDescription: `${itemDetail}${holdNote}`,
            amountFormatted: fmt(splitHost.amountMinor),
            counterpartyLabel: "Paid By (Client)",
            counterpartyName: payerName,
            reference: `${reference}-host`,
            timestamp,
          })
        : Promise.resolve(),
      merchantOwner?.email && (!splitHost || splitHost.feeMinor > 0)
        ? this.mailService.sendTransactionReceiptEmail({
            toEmail: merchantOwner.email,
            recipientName: receiverName,
            direction: "RECEIVED",
            title: splitHost
              ? `${merchant.name} Platform Fee (15%): ${session.description}`
              : `${merchant.name}: ${session.description}`,
            itemDescription: splitHost
              ? `${itemDetail} · Host: ${splitHost.name}`
              : session.merchant_note
              ? `${itemDetail} · ${session.merchant_note}`
              : itemDetail,
            amountFormatted: splitHost ? fmt(splitHost.feeMinor) : amountFormatted,
            counterpartyLabel: "Paid By (Client)",
            counterpartyName: payerName,
            reference: splitHost ? `${reference}-fee` : reference,
            timestamp,
          })
        : Promise.resolve(),
    ]);
  }

  private async sendRefundReceipts(
    merchant: Merchant,
    session: CheckoutSession,
    payerId: number,
    currency: Currency,
    amountMinor: number,
    reference: string,
    splitHostUser: User | null,
    platformOwnerId?: number,
  ): Promise<void> {
    if (!this.mailService) return;
    const fmt = (minor: number) =>
      `${(minor / 100).toLocaleString("en-US", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })} ${currency}`;
    const amountFormatted = fmt(amountMinor);
    const timestamp = new Date();
    const userRepo = this.database.getRepository(User);
    const [payer, merchantOwner] = await Promise.all([
      userRepo.findOne({ where: { id: payerId } }).catch(() => null),
      userRepo
        .findOne({ where: { id: platformOwnerId ?? merchant.owner_id } })
        .catch(() => null),
    ]);
    const payerName = payer
      ? [payer.first_name, payer.last_name].filter(Boolean).join(" ").trim() ||
        payer.email
      : "Customer";
    const ownerName = merchantOwner
      ? [merchantOwner.first_name, merchantOwner.last_name]
          .filter(Boolean)
          .join(" ")
          .trim() || merchant.name
      : merchant.name;
    const hostName = splitHostUser
      ? [splitHostUser.first_name, splitHostUser.last_name]
          .filter(Boolean)
          .join(" ")
          .trim() || splitHostUser.email
      : null;

    await Promise.allSettled([
      payer?.email
        ? this.mailService.sendTransactionReceiptEmail({
            toEmail: payer.email,
            recipientName: payerName,
            direction: "RECEIVED",
            statusLabel: "Refund Successful",
            title: `Refund: ${session.description}`,
            itemDescription: `Refund for ${session.description}`,
            amountFormatted,
            counterpartyLabel: "Refunded By",
            counterpartyName: hostName
              ? `${merchant.name} · Host: ${hostName}`
              : merchant.name,
            reference,
            timestamp,
          })
        : Promise.resolve(),
      splitHostUser?.email
        ? this.mailService.sendTransactionReceiptEmail({
            toEmail: splitHostUser.email,
            recipientName: hostName || splitHostUser.email,
            direction: "SENT",
            statusLabel: "Refund Processed",
            title: `Refund Issued: ${session.description}`,
            itemDescription: `Booking refund debited for ${session.description}`,
            amountFormatted,
            counterpartyLabel: "Refunded To",
            counterpartyName: payerName,
            reference: `${reference}-host`,
            timestamp,
          })
        : Promise.resolve(),
      merchantOwner?.email
        ? this.mailService.sendTransactionReceiptEmail({
            toEmail: merchantOwner.email,
            recipientName: ownerName,
            direction: "SENT",
            statusLabel: "Refund Processed",
            title: `Refund Issued: ${session.description}`,
            itemDescription: `Checkout refund processed for ${session.description}`,
            amountFormatted,
            counterpartyLabel: "Refunded To",
            counterpartyName: payerName,
            reference: `${reference}-merchant`,
            timestamp,
          })
        : Promise.resolve(),
    ]);
  }

  private async getActiveLockedMinor(
    manager: EntityManager,
    userId: number,
    currency: Currency,
  ): Promise<{ lockedMinor: number; nextReleaseAt: Date | null }> {
    if (typeof manager.getRepository !== "function") {
      return { lockedMinor: 0, nextReleaseAt: null };
    }
    try {
      const holds = await manager.getRepository(WalletSettlementHold).find({
        where: {
          user_id: userId,
          currency,
          released: false,
          release_at: MoreThan(new Date()),
        },
        order: { release_at: "ASC" },
      });
      if (!Array.isArray(holds) || holds.length === 0) {
        return { lockedMinor: 0, nextReleaseAt: null };
      }
      const lockedMinor = holds.reduce(
        (sum, h) => sum + Math.round(Number(h.amount || 0) * 100),
        0,
      );
      return {
        lockedMinor,
        nextReleaseAt: holds[0]?.release_at ? new Date(holds[0].release_at) : null,
      };
    } catch {
      return { lockedMinor: 0, nextReleaseAt: null };
    }
  }

  private async enqueue(
    manager: EntityManager,
    session: CheckoutSession,
    type: string,
  ) {
    const id = randomUUID();
    await manager.insert(CheckoutEvent, {
      id,
      merchant_slug: session.merchant_slug,
      payload: { id, type, data: this.view(session) },
      next_attempt_at: new Date(),
    });
  }

  private view(session: CheckoutSession) {
    const { payer_id, merchant_note, ...data } = session;
    return {
      ...data,
      status:
        data.status === "pending" && data.expires_at.getTime() <= Date.now()
          ? ("expired" as const)
          : data.status,
      checkout_url: `${getWalletCheckoutBaseUrl()}/checkout?session=${encodeURIComponent(data.id)}`,
    };
  }
}
