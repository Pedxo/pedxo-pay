import { createHash, createHmac } from "node:crypto";
import type { ExecutionContext } from "@nestjs/common";
import type { DataSource } from "typeorm";
import { Account } from "../account/entities/account.entity";
import type { User } from "../account/entities/user.entity";
import { Currency } from "../account/dto/account.dto";
import { Transactions } from "../transactions/entities/transaction.entity";
import { CheckoutEvent, CheckoutSession, Merchant } from "./checkout.entities";
import { checkoutSignature } from "./checkout-event.worker";
import { calculateQuotes } from "./checkout-fx.service";
import { MerchantCheckoutService } from "./merchant-checkout.service";
import { MerchantKeyGuard } from "./merchant-checkout.controller";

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
    quotes: [{ currency: Currency.NGN, rate: 1500, amount_minor: 150000 }],
  });
  const merchant = { name: "Hangaut", owner_id: 2 };
  const accounts = [
    { user_id: 1, balance },
    { user_id: 2, balance: 100 },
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
  return { session, accounts, manager, database, verifyPin, checkout };
}

describe("merchant checkout", () => {
  test("locks the quote and rounds to ledger minor units", () => {
    expect(calculateQuotes(199, { GBP: 0.82, NGN: 1499.81 })).toEqual([
      { currency: Currency.USD, rate: 1, amount_minor: 199 },
      { currency: Currency.GBP, rate: 0.82, amount_minor: 163 },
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
});
