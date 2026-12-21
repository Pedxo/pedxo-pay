import { AccountTypes, Currency } from "../account/dto/account.dto";
import { Account } from "../account/entities/account.entity";
import { Transactions } from "../transactions/entities/transaction.entity";
import { CheckoutEvent, Merchant } from "./checkout.entities";
import { WalletSettlementHold } from "./entities/settlement-hold.entity";
import { MerchantCheckoutService } from "./merchant-checkout.service";

describe("MerchantCheckoutService 85/15 split & settlement hold", () => {
  it("settles 85% to host with scheduled hold and 15% to platform owner", async () => {
    const session = {
      id: "sess_split_1",
      merchant_slug: "hangaut",
      merchant_order_id: "party_1_1",
      usd_amount_minor: 10000,
      description: "VIP Rooftop Party",
      items: [{ name: "VIP Ticket", quantity: 2 }],
      quotes: [{ currency: Currency.USD, rate: 1, amount_minor: 10000 }],
      status: "pending",
      expires_at: new Date(Date.now() + 60_000),
      split_recipient_email: "host@pedxo.com",
      platform_fee_bps: 1500,
      settlement_hold_days: 7,
    };

    const merchant = {
      slug: "hangaut",
      name: "Hangaut",
      owner_id: 2,
      return_origins: ["https://hangaut.pedxo.com"],
    } as Merchant;

    const hostUser = {
      id: 3,
      email: "host@pedxo.com",
      email_verified: true,
    };

    const payerAccount = {
      id: 11,
      user_id: 1,
      balance: 200,
      is_restricted: false,
      account_name: "Ada Guest",
      account_number: "2000000001",
    };
    const hostAccount = {
      id: 12,
      user_id: 3,
      balance: 10,
      is_restricted: false,
      account_name: "Club Host",
      account_number: "2000000003",
    };
    const platformAccount = {
      id: 13,
      user_id: 2,
      balance: 50,
      is_restricted: false,
      account_name: "Hangaut Main",
      account_number: "2000000002",
    };

    const manager = {
      findOne: jest
        .fn()
        .mockResolvedValueOnce(session)
        .mockResolvedValueOnce(hostUser),
      findOneByOrFail: jest.fn().mockResolvedValue(merchant),
      find: jest.fn().mockResolvedValue([payerAccount, hostAccount, platformAccount]),
      save: jest.fn(),
      insert: jest.fn(),
    };
    const database = { transaction: jest.fn((cb) => cb(manager)) };
    const checkout = new MerchantCheckoutService(
      database as never,
      undefined as never,
      { verifyPin: jest.fn().mockResolvedValue(true) } as never,
      undefined as never,
    );

    const res = await checkout.pay(
      { id: 1, email: "ada@pedxo.com", email_verified: true } as never,
      "sess_split_1",
      { currency: Currency.USD, pin: "135790" },
    );

    expect(res.status).toBe("paid");
    expect(payerAccount.balance).toBe(100);
    expect(hostAccount.balance).toBe(95); // +85.00 USD (85%)
    expect(platformAccount.balance).toBe(65); // +15.00 USD (15%)

    expect(manager.save).toHaveBeenCalledWith(Account, [
      payerAccount,
      hostAccount,
      platformAccount,
    ]);
    expect(manager.save).toHaveBeenCalledWith(
      Transactions,
      expect.arrayContaining([
        expect.objectContaining({ account_number: "2000000001", amount: -100 }),
        expect.objectContaining({ account_number: "2000000003", amount: 85 }),
        expect.objectContaining({ account_number: "2000000002", amount: 15 }),
      ]),
    );
    expect(manager.insert).toHaveBeenCalledWith(
      WalletSettlementHold,
      expect.objectContaining({
        user_id: 3,
        account_id: 12,
        currency: Currency.USD,
        amount: 85,
        checkout_session_id: "sess_split_1",
        released: false,
      }),
    );
    expect(manager.insert).toHaveBeenCalledWith(
      CheckoutEvent,
      expect.anything(),
    );
  });
});
