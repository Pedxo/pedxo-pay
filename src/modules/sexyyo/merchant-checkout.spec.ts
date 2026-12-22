import { createHash, createHmac } from "node:crypto";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  type ExecutionContext,
} from "@nestjs/common";
import type { DataSource } from "typeorm";
import { Account } from "../account/entities/account.entity";
import { User } from "../account/entities/user.entity";
import { AccountTypes, Currency } from "../account/dto/account.dto";
import { Transactions } from "../transactions/entities/transaction.entity";
import { CheckoutEvent, CheckoutSession, Merchant } from "./checkout.entities";
import {
  CheckoutEventWorker,
  checkoutSignature,
} from "./checkout-event.worker";
import { calculateQuotes } from "./checkout-fx.service";
import { MerchantCheckoutService } from "./merchant-checkout.service";
import { MerchantKeyGuard } from "./merchant-checkout.controller";
import {
  LOCAL_DEV_PAYER_MIN_BALANCES,
  seedLocalCheckoutFixtures,
} from "./local-dev-seed";
import { WALLET_CURRENCIES } from "./utils/wallet-currencies";

const user = { id: 1, email_verified: true } as User;
const approval = { currency: Currency.NGN, pin: "123456" };

function fixture(balance = 4000, expired = false) {
  const session = Object.assign(new CheckoutSession(), {
    id: "c041acb1-f55d-4653-8ae4-cdfd49a4b00a",
    merchant_slug: "hangaut",
    merchant_order_id: "order-1",
    status: "pending",
    expires_at: new Date(Date.now() + (expired ? -10000 : 60000)),
    description: "Party",
    success_url: "https://hangaut.pedxo.com/pay/return?result=success",
    cancel_url: "https://hangaut.pedxo.com/pay/return?result=cancelled",
    quotes: [{ currency: Currency.NGN, rate: 1500, amount_minor: 150000 }],
    payer_id: null,
  });
  const merchant = {
    slug: "hangaut",
    name: "Hangaut",
    owner_id: 2,
    return_origins: ["https://hangaut.pedxo.com"],
  } as Merchant;
  const accounts = [
    {
      user_id: 1,
      balance,
      is_restricted: false,
      restriction_reason: null,
      account_name: "Payer",
      account_number: "1000000001",
    },
    {
      user_id: 2,
      balance: 100,
      is_restricted: false,
      restriction_reason: null,
      account_name: "Hangaut",
      account_number: "1000000002",
    },
  ];
  const manager = {
    findOne: jest.fn().mockResolvedValue(session),
    find: jest.fn().mockResolvedValue(accounts),
    findOneByOrFail: jest.fn().mockResolvedValue(merchant),
    save: jest.fn(),
    insert: jest.fn(),
  };
  const database = { transaction: jest.fn((run) => run(manager)) };
  const verifyPin = jest.fn().mockResolvedValue(true);
  const checkout = new MerchantCheckoutService(
    database as never,
    undefined,
    { verifyPin } as never,
    undefined,
  );
  return {
    session,
    merchant,
    accounts,
    manager,
    database,
    verifyPin,
    checkout,
  };
}

describe("merchant checkout", () => {
  const originalEnv = { ...process.env };
  const originalFetch = global.fetch;

  afterEach(() => {
    process.env = { ...originalEnv };
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  test("locks the quote and rounds to ledger minor units", () => {
    expect(
      calculateQuotes(199, { GBP: 0.82, EUR: 0.92, NGN: 1499.81 }),
    ).toEqual([
      { currency: Currency.USD, rate: 1, amount_minor: 199 },
      { currency: Currency.GBP, rate: 0.82, amount_minor: 163 },
      { currency: Currency.EUR, rate: 0.92, amount_minor: 183 },
      { currency: Currency.NGN, rate: 1499.81, amount_minor: 298462 },
      { currency: Currency.USDT, rate: 1, amount_minor: 199 },
      { currency: Currency.USDC, rate: 1, amount_minor: 199 },
    ]);
    expect(() => calculateQuotes(199, {})).toThrow("valid exchange quote");
  });

  test("settles both ledger legs and creates the paid event in one transaction; rejects a repeat", async () => {
    const { checkout, session, accounts, manager } = fixture();
    await expect(
      checkout.pay(user, session.id, approval),
    ).resolves.toMatchObject({ status: "paid", paid_amount_minor: 150000 });
    expect(accounts.map(({ balance }) => balance)).toEqual([2500, 1600]);
    expect(manager.save).toHaveBeenCalledWith(Account, accounts);
    expect(manager.save).toHaveBeenCalledWith(Transactions, [
      expect.objectContaining({ amount: -1500 }),
      expect.objectContaining({ amount: 1500 }),
    ]);
    expect(manager.insert).toHaveBeenCalledWith(
      CheckoutEvent,
      expect.objectContaining({
        payload: expect.objectContaining({ type: "checkout.paid" }),
      }),
    );
    await expect(checkout.pay(user, session.id, approval)).rejects.toThrow(
      "no longer payable",
    );
    expect(manager.insert).toHaveBeenCalledTimes(1);
  });

  test("does not charge again for a second session of an already paid booking", async () => {
    const { checkout, session, accounts, manager } = fixture();
    manager.findOne
      .mockResolvedValueOnce(session)
      .mockResolvedValueOnce({ id: "earlier-session", status: "paid" });
    await expect(checkout.pay(user, session.id, approval)).rejects.toThrow(
      "already paid",
    );
    expect(accounts.map(({ balance }) => balance)).toEqual([4000, 100]);
    expect(manager.save).not.toHaveBeenCalled();
    expect(manager.insert).not.toHaveBeenCalled();
  });

  test("keeps private merchant_note off payer view and debit leg, while recording it on merchant credit leg", async () => {
    const { checkout, session, manager } = fixture();
    (session as any).merchant_note = "Host: Ada Events";
    const paidView = await checkout.pay(user, session.id, approval);
    expect((paidView as any).merchant_note).toBeUndefined();
    expect(manager.save).toHaveBeenCalledWith(Transactions, [
      expect.objectContaining({
        amount: -1500,
        narration: expect.not.stringContaining("Host: Ada Events"),
      }),
      expect.objectContaining({
        amount: 1500,
        narration: expect.stringContaining("Host: Ada Events"),
      }),
    ]);
  });

  test("rejects wrong PIN without opening a transaction", async () => {
    const { checkout, session, verifyPin, database } = fixture();
    verifyPin.mockResolvedValue(false);
    await expect(checkout.pay(user, session.id, approval)).rejects.toThrow(
      "Invalid transaction PIN",
    );
    expect(database.transaction).not.toHaveBeenCalled();
  });

  test.each([
    [100, false, "Insufficient wallet balance"],
    [4000, true, "no longer payable"],
  ])(
    "rejects unavailable funds or expired checkout",
    async (balance, expired, message) => {
      const { checkout, session, manager } = fixture(balance, expired);
      await expect(checkout.pay(user, session.id, approval)).rejects.toThrow(
        message,
      );
      expect(manager.save).not.toHaveBeenCalled();
      expect(manager.insert).not.toHaveBeenCalled();
    },
  );

  test("signs the exact raw body with its timestamp", () => {
    const digest = createHmac("sha256", "fixture-key")
      .update('1700000000.{"status":"paid"}')
      .digest("hex");
    expect(
      checkoutSignature('{"status":"paid"}', 1700000000, "fixture-key"),
    ).toBe(`t=1700000000,v1=${digest}`);
  });

  test("accepts only a registered merchant key hash", async () => {
    const key = "a".repeat(43);
    const merchant = new Merchant();
    const findOneBy = jest
      .fn()
      .mockResolvedValueOnce(merchant)
      .mockResolvedValueOnce(null);
    const guard = new MerchantKeyGuard({
      getRepository: () => ({ findOneBy }),
    } as unknown as DataSource);
    const request = { get: () => key, merchant: null };
    const context = {
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext;
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(findOneBy).toHaveBeenCalledWith({
      api_key_hash: createHash("sha256").update(key).digest("hex"),
    });
    expect(request.merchant).toBe(merchant);
    await expect(guard.canActivate(context)).rejects.toThrow("Unauthorized");
  });

  describe("create() URL policy, WALLET_CHECKOUT_URL, idempotency, and quote locking", () => {
    function createFixture(
      returnOrigins: string[],
      quotes = [{ currency: Currency.NGN, rate: 1500, amount_minor: 150000 }],
    ) {
      let savedSession: CheckoutSession | null = null;
      const repo = {
        findOneBy: jest.fn(async () => savedSession),
        create: jest.fn((data) => Object.assign(new CheckoutSession(), data)),
        insert: jest.fn(async (session) => {
          savedSession = session;
        }),
      };
      const database = {
        getRepository: jest.fn(() => repo),
      };
      const fx = {
        quote: jest.fn().mockResolvedValue(quotes),
      };
      const service = new MerchantCheckoutService(
        database as never,
        fx as never,
        {} as never,
        {} as never,
      );
      const merchant = {
        slug: "hangaut",
        name: "Hangaut",
        owner_id: 2,
        return_origins: returnOrigins,
      } as Merchant;
      return { service, merchant, repo, fx };
    }

    test("parameterizes WALLET_CHECKOUT_URL with default and normalized custom values", async () => {
      delete process.env.WALLET_CHECKOUT_URL;
      process.env.APP_ENV = "development";
      const expiresAt = new Date(Date.now() + 600_000).toISOString();
      const { service, merchant } = createFixture(["http://localhost:5173"]);

      const dto = {
        merchant_order_id: "order-local-1",
        usd_amount_minor: 100,
        description: "Hangaut Ticket",
        items: [{ name: "VIP Pass", quantity: 1 }],
        expires_at: expiresAt,
        success_url: "http://localhost:5173/pay/return?result=success",
        cancel_url: "http://localhost:5173/pay/return?result=cancelled",
      };

      const defaultRes = await service.create(merchant, dto);
      expect(defaultRes.checkout_url).toBe(
        `https://wallet.pedxo.com/checkout?session=${encodeURIComponent(defaultRes.id)}`,
      );

      process.env.WALLET_CHECKOUT_URL = "http://localhost:5174///";
      const localRes = await service.create(merchant, dto);
      expect(localRes.id).toBe(defaultRes.id);
      expect(localRes.checkout_url).toBe(
        `http://localhost:5174/checkout?session=${encodeURIComponent(localRes.id)}`,
      );
    });

    test("allows loopback HTTP return URLs in non-prod and rejects them in production or when disallowed", async () => {
      const expiresAt = new Date(Date.now() + 600_000).toISOString();
      const dto = {
        merchant_order_id: "order-env-1",
        usd_amount_minor: 100,
        description: "Hangaut Ticket",
        items: [{ name: "General", quantity: 1 }],
        expires_at: expiresAt,
        success_url: "http://localhost:5173/pay/return?result=success",
        cancel_url: "http://localhost:5173/pay/return?result=cancelled",
      };

      process.env.APP_ENV = "production";
      delete process.env.WALLET_CHECKOUT_URL;
      const prod = createFixture(["http://localhost:5173"]);
      await expect(prod.service.create(prod.merchant, dto)).rejects.toThrow(
        BadRequestException,
      );

      process.env.APP_ENV = "development";
      process.env.ALLOW_LOCAL_CHECKOUT_URLS = "false";
      const disabled = createFixture(["http://localhost:5173"]);
      await expect(
        disabled.service.create(disabled.merchant, dto),
      ).rejects.toThrow(BadRequestException);

      process.env.ALLOW_LOCAL_CHECKOUT_URLS = "true";
      const badHost = createFixture(["http://evil.example.com"]);
      await expect(
        badHost.service.create(badHost.merchant, {
          ...dto,
          success_url: "http://evil.example.com/ok",
          cancel_url: "http://evil.example.com/cancel",
        }),
      ).rejects.toThrow(BadRequestException);
    });

    test("rejects mismatched idempotent repeat with ConflictException and locks quotes at creation", async () => {
      process.env.APP_ENV = "development";
      const expiresAt = new Date(Date.now() + 600_000).toISOString();
      const { service, merchant, fx } = createFixture(
        ["http://localhost:5173"],
        [{ currency: Currency.NGN, rate: 1500, amount_minor: 150000 }],
      );
      const dto = {
        merchant_order_id: "order-idem-1",
        usd_amount_minor: 100,
        description: "Ticket",
        items: [{ name: "GA", quantity: 1 }],
        expires_at: expiresAt,
        success_url: "http://localhost:5173/pay/return?result=success",
        cancel_url: "http://localhost:5173/pay/return?result=cancelled",
      };

      const first = await service.create(merchant, dto);
      fx.quote.mockResolvedValue([
        { currency: Currency.NGN, rate: 1800, amount_minor: 180000 },
      ]);
      const second = await service.create(merchant, dto);
      expect(second.id).toBe(first.id);
      expect(second.quotes).toEqual(first.quotes);

      await expect(
        service.create(merchant, { ...dto, usd_amount_minor: 200 }),
      ).rejects.toThrow(ConflictException);
    });
  });

  describe("pay() restriction and validation checks", () => {
    test("throws ForbiddenException when debit (payer) wallet is restricted without mutating balances or events", async () => {
      const { checkout, session, accounts, manager } = fixture();
      accounts[0].is_restricted = true;
      accounts[0].restriction_reason = "Compliance review in progress";

      await expect(checkout.pay(user, session.id, approval)).rejects.toThrow(
        new ForbiddenException("Compliance review in progress"),
      );
      expect(accounts[0].balance).toBe(4000);
      expect(accounts[1].balance).toBe(100);
      expect(manager.save).not.toHaveBeenCalled();
      expect(manager.insert).not.toHaveBeenCalled();
    });

    test("throws ForbiddenException with default message when credit (merchant) wallet is restricted", async () => {
      const { checkout, session, accounts, manager } = fixture();
      accounts[1].is_restricted = true;
      accounts[1].restriction_reason = null;

      await expect(checkout.pay(user, session.id, approval)).rejects.toThrow(
        new ForbiddenException("Merchant NGN wallet is currently restricted."),
      );
      expect(manager.save).not.toHaveBeenCalled();
      expect(manager.insert).not.toHaveBeenCalled();
    });

    test("throws ForbiddenException with default message when debit wallet has no custom restriction_reason", async () => {
      const { checkout, session, accounts, manager } = fixture();
      accounts[0].is_restricted = true;
      accounts[0].restriction_reason = null;

      await expect(checkout.pay(user, session.id, approval)).rejects.toThrow(
        new ForbiddenException("Your NGN wallet is currently restricted."),
      );
      expect(manager.save).not.toHaveBeenCalled();
    });

    test("rejects unverified email and self-payment", async () => {
      const { checkout, session, database } = fixture();
      await expect(
        checkout.pay(
          { id: 1, email_verified: false } as User,
          session.id,
          approval,
        ),
      ).rejects.toThrow(BadRequestException);
      expect(database.transaction).not.toHaveBeenCalled();

      await expect(
        checkout.pay(
          { id: 2, email_verified: true } as User,
          session.id,
          approval,
        ),
      ).rejects.toThrow("Cannot pay your own merchant account.");
    });
  });

  describe("cancel(), cancelByPayer(), expire(), and CheckoutEventWorker", () => {
    test("merchant cancel() emits checkout.cancelled once and is idempotent on repeat", async () => {
      const { checkout, session, merchant, manager } = fixture();

      const first = await checkout.cancel(merchant, session.id);
      expect(first.status).toBe("cancelled");
      expect(manager.save).toHaveBeenCalledTimes(1);
      expect(manager.insert).toHaveBeenCalledTimes(1);
      expect(manager.insert).toHaveBeenCalledWith(
        CheckoutEvent,
        expect.objectContaining({
          merchant_slug: "hangaut",
          payload: expect.objectContaining({
            type: "checkout.cancelled",
            data: expect.objectContaining({
              id: session.id,
              status: "cancelled",
            }),
          }),
        }),
      );

      const second = await checkout.cancel(merchant, session.id);
      expect(second.status).toBe("cancelled");
      expect(manager.insert).toHaveBeenCalledTimes(1);
    });

    test("merchant cancel() throws ConflictException on paid session", async () => {
      const { checkout, session, merchant } = fixture();
      session.status = "paid";
      await expect(checkout.cancel(merchant, session.id)).rejects.toThrow(
        ConflictException,
      );
    });

    test("cancelByPayer() cancels pending session, emits checkout.cancelled, and handles idempotency & conflicts", async () => {
      const { checkout, session, manager } = fixture();

      const cancelled = await checkout.cancelByPayer(user, session.id);
      expect(cancelled.status).toBe("cancelled");
      expect(cancelled.cancel_url).toBe(session.cancel_url);
      expect(manager.insert).toHaveBeenCalledWith(
        CheckoutEvent,
        expect.objectContaining({
          payload: expect.objectContaining({ type: "checkout.cancelled" }),
        }),
      );

      // Idempotent repeat does not enqueue duplicate event
      const repeat = await checkout.cancelByPayer(user, session.id);
      expect(repeat.status).toBe("cancelled");
      expect(manager.insert).toHaveBeenCalledTimes(1);

      // Mismatched payer_id throws NotFoundException
      session.payer_id = 999;
      await expect(checkout.cancelByPayer(user, session.id)).rejects.toThrow(
        NotFoundException,
      );

      // Paid or refunded throws ConflictException
      session.payer_id = 1;
      session.status = "paid";
      await expect(checkout.cancelByPayer(user, session.id)).rejects.toThrow(
        ConflictException,
      );
      session.status = "refunded";
      await expect(checkout.cancelByPayer(user, session.id)).rejects.toThrow(
        ConflictException,
      );
    });

    test("cancelByPayer() on expired session returns expired view without emitting checkout.cancelled", async () => {
      const { checkout, session, manager } = fixture(4000, true);
      const result = await checkout.cancelByPayer(user, session.id);
      expect(result.status).toBe("expired");
      expect(result.cancel_url).toBe(session.cancel_url);
      expect(manager.save).not.toHaveBeenCalled();
      expect(manager.insert).not.toHaveBeenCalled();
    });

    test("expire() transitions past-due pending session to expired and enqueues checkout.expired", async () => {
      const { checkout, session, manager } = fixture(4000, true);
      await checkout.expire(session.id);
      expect(session.status).toBe("expired");
      expect(manager.save).toHaveBeenCalledWith(session);
      expect(manager.insert).toHaveBeenCalledWith(
        CheckoutEvent,
        expect.objectContaining({
          payload: expect.objectContaining({
            type: "checkout.expired",
            data: expect.objectContaining({ status: "expired" }),
          }),
        }),
      );
    });

    test("CheckoutEventWorker delivers signed webhooks and retries on failure", async () => {
      const event = {
        id: "evt-1",
        merchant_slug: "hangaut",
        attempts: 0,
        next_attempt_at: new Date(Date.now() - 1000),
        payload: {
          id: "evt-1",
          type: "checkout.cancelled",
          data: { id: "sess-1", status: "cancelled" },
        },
      };
      const merchant = {
        slug: "hangaut",
        webhook_url: "http://localhost:3400/bookings/pedxo/webhook",
        webhook_secret: "local-webhook-secret",
      };
      const eventRepo = {
        find: jest.fn().mockResolvedValue([event]),
        update: jest.fn().mockResolvedValue({ affected: 1 }),
      };
      const sessionRepo = {
        find: jest.fn().mockResolvedValue([]),
      };
      const merchantRepo = {
        findOneByOrFail: jest.fn().mockResolvedValue(merchant),
      };
      const database = {
        getRepository: jest.fn((entity) => {
          if (entity === CheckoutSession) return sessionRepo;
          if (entity === CheckoutEvent) return eventRepo;
          if (entity === Merchant) return merchantRepo;
          return null;
        }),
      };

      global.fetch = jest.fn().mockResolvedValue({ ok: true } as Response);
      const worker = new CheckoutEventWorker(
        database as never,
        { expire: jest.fn() } as never,
      );
      await (worker as unknown as { tick: () => Promise<void> }).tick();

      expect(global.fetch).toHaveBeenCalledWith(
        merchant.webhook_url,
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify(event.payload),
          redirect: "error",
        }),
      );
      const headers = (global.fetch as jest.Mock).mock.calls[0][1].headers;
      const sigHeader = headers["Pedxo-Signature"] as string;
      const match = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(sigHeader);
      expect(match).not.toBeNull();
      const expected = checkoutSignature(
        JSON.stringify(event.payload),
        Number(match![1]),
        merchant.webhook_secret,
      );
      expect(sigHeader).toBe(expected);
      expect(eventRepo.update).toHaveBeenLastCalledWith(
        { id: "evt-1", attempts: 1 },
        { next_attempt_at: null },
      );

      // Failure retains retry next_attempt_at (does not null it out)
      eventRepo.update.mockClear();
      global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 502 } as Response);
      await (worker as unknown as { tick: () => Promise<void> }).tick();
      expect(eventRepo.update).toHaveBeenCalledTimes(1);
      expect(eventRepo.update.mock.calls[0][1].next_attempt_at).toBeInstanceOf(
        Date,
      );
    });
  });

  describe("local-dev-seed.ts", () => {
    test("rejects production environment even if ALLOW_LOCAL_CHECKOUT_URLS=true", async () => {
      process.env.APP_ENV = "production";
      process.env.ALLOW_LOCAL_CHECKOUT_URLS = "true";
      await expect(
        seedLocalCheckoutFixtures({} as DataSource),
      ).rejects.toThrow("disabled in production");
    });

    test("idempotently seeds owner, merchant, and funded payer without rotating existing keys", async () => {
      process.env.APP_ENV = "development";
      delete process.env.ALLOW_LOCAL_CHECKOUT_URLS;

      const users: User[] = [];
      const accounts: Account[] = [];
      const merchants: Merchant[] = [];
      const transactions: Transactions[] = [];
      let nextUserId = 1;
      let nextAccId = 1;

      const manager = {
        findOneBy: jest.fn(async (entity, where) => {
          if (entity === User) {
            return users.find((u) => u.email === where.email) ?? null;
          }
          if (entity === Merchant) {
            return merchants.find((m) => m.slug === where.slug) ?? null;
          }
          return null;
        }),
        find: jest.fn(async (entity, opts) => {
          if (entity === Account && opts?.where?.user_id != null) {
            return accounts.filter(
              (a) =>
                a.user_id === opts.where.user_id && a.type === opts.where.type,
            );
          }
          if (entity === Account) {
            return [...accounts].sort((a, b) => b.id - a.id).slice(0, 1);
          }
          return [];
        }),
        create: jest.fn((entity, data) => Object.assign(new entity(), data)),
        save: jest.fn(async (entity, row) => {
          if (entity === User) {
            if (!row.id) {
              row.id = nextUserId++;
              users.push(row);
            }
            return row;
          }
          if (entity === Account) {
            if (!row.id) {
              row.id = nextAccId++;
              accounts.push(row);
            }
            return row;
          }
          if (entity === Merchant) {
            return row;
          }
          if (entity === Transactions) {
            transactions.push(row);
            return row;
          }
          return row;
        }),
        insert: jest.fn(async (entity, row) => {
          if (entity === Merchant) {
            merchants.push(Object.assign(new Merchant(), row));
          }
        }),
      };

      const fakeDataSource = {
        transaction: jest.fn((cb) => cb(manager)),
      } as unknown as DataSource;

      const first = await seedLocalCheckoutFixtures(fakeDataSource);
      expect(first.merchantSlug).toBe("hangaut");
      expect(first.merchantKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(first.webhookSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(first.payerPassword).toBeTruthy();
      expect(first.payerPin).toMatch(/^\d{6}$/);
      expect(first.payerTopUps).toHaveLength(WALLET_CURRENCIES.length);
      expect(merchants).toHaveLength(1);
      expect(merchants[0].api_key_hash).toBe(
        createHash("sha256").update(first.merchantKey!).digest("hex"),
      );
      expect(accounts).toHaveLength(WALLET_CURRENCIES.length * 2);
      for (const currency of WALLET_CURRENCIES) {
        const payerWallet = accounts.find(
          (a) =>
            a.user_id === first.payerId &&
            a.currency === currency &&
            a.type === AccountTypes.SAVING,
        );
        expect(payerWallet?.balance).toBe(
          LOCAL_DEV_PAYER_MIN_BALANCES[currency],
        );
      }

      // Second run is idempotent: preserves keys and performs zero extra top-ups
      const second = await seedLocalCheckoutFixtures(fakeDataSource);
      expect(second.merchantKeyRotated).toBe(false);
      expect(second.webhookSecretRotated).toBe(false);
      expect(second.merchantKey).toBeUndefined();
      expect(second.webhookSecret).toBeUndefined();
      expect(second.payerTopUps).toEqual([]);
      expect(merchants[0].api_key_hash).toBe(
        createHash("sha256").update(first.merchantKey!).digest("hex"),
      );
    });
  });
});
