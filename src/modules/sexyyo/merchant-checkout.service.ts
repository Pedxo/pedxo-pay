import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { DataSource, EntityManager, In } from "typeorm";
import { Account } from "../account/entities/account.entity";
import { User } from "../account/entities/user.entity";
import { AccountTypes, Currency } from "../account/dto/account.dto";
import { Transactions } from "../transactions/entities/transaction.entity";
import {
  TransactionStatus,
  TransactionTypes,
} from "../transactions/transactionEnum/transaction.enum";
import { CheckoutEvent, CheckoutSession, Merchant } from "./checkout.entities";
import { CreateCheckoutDto, PayCheckoutDto } from "./checkout.dto";
import { CheckoutFxService } from "./checkout-fx.service";
import { SexyyoAuthService } from "./services/sexyyo-auth.service";
import { SexyyoWalletService } from "./services/sexyyo-wallet.service";
import { SexyyoMailService } from "./services/sexyyo-mail.service";
import {
  getWalletCheckoutBaseUrl,
  parseAllowedCheckoutUrl,
} from "./utils/checkout-env";

@Injectable()
export class MerchantCheckoutService {
  constructor(
    private readonly database: DataSource,
    private readonly fx: CheckoutFxService,
    private readonly auth: SexyyoAuthService,
    private readonly wallet: SexyyoWalletService,
    @Optional() private readonly mailService?: SexyyoMailService,
  ) {}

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
    const session = repository.create({
      ...dto,
      ...order,
      id: randomUUID(),
      status: "pending",
      expires_at: expiresAt,
      quotes: await this.fx.quote(dto.usd_amount_minor),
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
      const reference = randomUUID();
      const settled = await this.move(
        manager,
        merchant,
        session,
        user.id,
        merchant.owner_id,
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
    return this.database.transaction(async (manager) => {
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
      await this.move(
        manager,
        merchant,
        session,
        merchant.owner_id,
        session.payer_id,
        session.paid_currency,
        session.paid_amount_minor,
        randomUUID(),
        true,
      );
      session.status = "refunded";
      await manager.save(session);
      await this.enqueue(manager, session, "checkout.refunded");
      return this.view(session);
    });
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
    if (creditOpening + amount > 9_999_999_999)
      throw new ConflictException("Wallet balance limit exceeded.");
    debit.balance = (debitOpening - amount) / 100;
    credit.balance = (creditOpening + amount) / 100;
    await manager.save(Account, [debit, credit]);
    const itemSummary = Array.isArray(session.items) && session.items.length > 0
      ? session.items.map((it) => `${it.name}${it.quantity > 1 ? ` x${it.quantity}` : ""}`).join(", ")
      : session.description;
    const clientName = refund ? credit.account_name : debit.account_name;
    const details = {
      currency,
      status: TransactionStatus.SUCCESSFUL,
      payment_ref: reference,
      ini_reference: session.id,
      initiator_name: debit.account_name,
      initiator_accountNumber: debit.account_number,
      recipient_name: credit.account_name,
      recipient_accountNumber: credit.account_number,
      narration: `${refund ? "Refund" : "Checkout"}: ${session.description} — ${merchant.name} (Client: ${clientName})`.slice(0, 180),
      description: `${refund ? "Refund for" : "Item:"} ${itemSummary} · Client: ${clientName} · Order: ${session.merchant_order_id}`.slice(0, 240),
    };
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
    };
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
  ): Promise<void> {
    if (!this.mailService) return;
    const amountFormatted = `${(amountMinor / 100).toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })} ${currency}`;
    const itemSummary = Array.isArray(session.items) && session.items.length > 0
      ? session.items.map((it) => `${it.name} (x${it.quantity})`).join(", ")
      : session.description;
    const itemDetail = `${session.description} — ${itemSummary}`;
    const timestamp = session.paid_at || new Date();

    const merchantOwner = await this.database
      .getRepository(User)
      .findOne({ where: { id: merchant.owner_id } })
      .catch(() => null);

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
            counterpartyName: `${merchant.name} (${receiverName})`,
            reference,
            timestamp,
          })
        : Promise.resolve(),
      merchantOwner?.email
        ? this.mailService.sendTransactionReceiptEmail({
            toEmail: merchantOwner.email,
            recipientName: receiverName,
            direction: "RECEIVED",
            title: `${merchant.name}: ${session.description}`,
            itemDescription: itemDetail,
            amountFormatted,
            counterpartyLabel: "Paid By (Client)",
            counterpartyName: payerName,
            reference,
            timestamp,
          })
        : Promise.resolve(),
    ]);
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
    const { payer_id, ...data } = session;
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
