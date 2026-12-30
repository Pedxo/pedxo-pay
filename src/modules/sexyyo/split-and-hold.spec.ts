import { BadRequestException } from "@nestjs/common";
import { AccountTypes, Currency } from "../account/dto/account.dto";
import { Account } from "../account/entities/account.entity";
import { Transactions } from "../transactions/entities/transaction.entity";
import { CheckoutEvent, Merchant } from "./checkout.entities";
import { WalletSettlementHold } from "./entities/settlement-hold.entity";
import { MerchantCheckoutService } from "./merchant-checkout.service";
import { SexyyoTransactionService } from "./services/sexyyo-transaction.service";

describe("MerchantCheckoutService 85/15 split, refund & withdrawal hold", () => {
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

  it("auto-provisions missing host currency wallet during split checkout", async () => {
    const session = {
      id: "sess_split_eur",
      merchant_slug: "hangaut",
      merchant_order_id: "party_eur_1",
      usd_amount_minor: 10000,
      description: "Euro Event",
      items: [{ name: "Ticket", quantity: 1 }],
      quotes: [{ currency: Currency.EUR, rate: 0.92, amount_minor: 9200 }],
      status: "pending",
      expires_at: new Date(Date.now() + 60_000),
      split_recipient_email: "host@pedxo.com",
      platform_fee_bps: 1500,
      settlement_hold_days: 7,
    };
    const merchant = { slug: "hangaut", name: "Hangaut", owner_id: 2 } as Merchant;
    const hostUser = { id: 3, first_name: "Club", last_name: "Host", email: "host@pedxo.com" };
    const payerAccount = { id: 11, user_id: 1, balance: 200, is_restricted: false, account_name: "Ada", account_number: "2000000001" };
    const platformAccount = { id: 13, user_id: 2, balance: 50, is_restricted: false, account_name: "Hangaut", account_number: "2000000002" };
    const createdHostAccount = {
      id: 99,
      user_id: 3,
      balance: 0,
      is_restricted: false,
      account_name: "Club Host",
      account_number: "3456789012",
      currency: Currency.EUR,
      type: AccountTypes.SAVING,
    };

    const accountRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((data) => ({ ...createdHostAccount, ...data })),
      save: jest.fn(async (acc) => acc),
    };
    const manager = {
      findOne: jest
        .fn()
        .mockResolvedValueOnce(session)
        .mockResolvedValueOnce(hostUser)
        .mockResolvedValueOnce(hostUser),
      findOneByOrFail: jest.fn().mockResolvedValue(merchant),
      find: jest.fn().mockResolvedValue([payerAccount, platformAccount]),
      getRepository: jest.fn().mockReturnValue(accountRepo),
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
      "sess_split_eur",
      { currency: Currency.EUR, pin: "135790" },
    );

    expect(res.status).toBe("paid");
    expect(accountRepo.save).toHaveBeenCalledTimes(1);
    expect(payerAccount.balance).toBe(108); // 200 - 92
  });

  it("reverses 85% from host and 15% from merchant on split refund and releases the hold", async () => {
    const session = {
      id: "sess_split_refund",
      merchant_slug: "hangaut",
      merchant_order_id: "party_ref_1",
      usd_amount_minor: 10000,
      description: "VIP Rooftop Party",
      items: [{ name: "VIP Ticket", quantity: 2 }],
      quotes: [{ currency: Currency.USD, rate: 1, amount_minor: 10000 }],
      status: "paid",
      payer_id: 1,
      paid_currency: Currency.USD,
      paid_amount_minor: 10000,
      expires_at: new Date(Date.now() + 60_000),
      split_recipient_email: "host@pedxo.com",
      platform_fee_bps: 1500,
      settlement_hold_days: 7,
    };
    const merchant = { slug: "hangaut", name: "Hangaut", owner_id: 2 } as Merchant;
    const hostUser = { id: 3, email: "host@pedxo.com" };
    const payerAccount = { id: 11, user_id: 1, balance: 100, account_name: "Ada", account_number: "2000000001" };
    const hostAccount = { id: 12, user_id: 3, balance: 95, account_name: "Club Host", account_number: "2000000003" };
    const platformAccount = { id: 13, user_id: 2, balance: 65, account_name: "Hangaut", account_number: "2000000002" };

    const manager = {
      findOne: jest
        .fn()
        .mockResolvedValueOnce(session)
        .mockResolvedValueOnce(hostUser),
      find: jest.fn().mockResolvedValue([hostAccount, platformAccount, payerAccount]),
      save: jest.fn(),
      insert: jest.fn(),
      update: jest.fn(),
    };
    const database = { transaction: jest.fn((cb) => cb(manager)) };
    const checkout = new MerchantCheckoutService(
      database as never,
      undefined as never,
      undefined as never,
      undefined as never,
    );

    const res = await checkout.refund(merchant, "sess_split_refund");

    expect(res.status).toBe("refunded");
    expect(hostAccount.balance).toBe(10); // 95 - 85
    expect(platformAccount.balance).toBe(50); // 65 - 15
    expect(payerAccount.balance).toBe(200); // 100 + 100
    expect(manager.update).toHaveBeenCalledWith(
      WalletSettlementHold,
      { checkout_session_id: "sess_split_refund", released: false },
      { released: true },
    );
  });

  it("blocks withdrawing locked host funds before release_at and allows once unlocked", async () => {
    const userAccount = {
      id: 12,
      user_id: 3,
      account_number: "2000000003",
      account_name: "Club Host",
      currency: Currency.USD,
      type: AccountTypes.SAVING,
      balance: 100,
      is_restricted: false,
    };
    const poolAccount = {
      id: 99,
      account_number: "9000000001",
      account_name: "Pool",
      currency: Currency.USD,
      type: AccountTypes.POOL,
      balance: 500,
    };

    const activeHold = {
      id: 1,
      user_id: 3,
      currency: Currency.USD,
      amount: 85,
      release_at: new Date(Date.now() + 7 * 86_400_000),
      released: false,
    };

    const makeTxService = (holds: any[]) => {
      const queryRunner = {
        connect: jest.fn(),
        startTransaction: jest.fn(),
        commitTransaction: jest.fn(),
        rollbackTransaction: jest.fn(),
        release: jest.fn(),
        manager: {
          findOne: jest
            .fn()
            .mockResolvedValueOnce({ ...userAccount })
            .mockResolvedValueOnce({ ...poolAccount }),
          find: jest.fn().mockResolvedValue(holds),
          save: jest.fn(async (_e, v) => v),
          create: jest.fn((_e, v) => v),
        },
      };
      const accountRepo = {
        findOne: jest.fn().mockResolvedValue(poolAccount),
      };
      const dataSource = {
        createQueryRunner: jest.fn().mockReturnValue(queryRunner),
        getRepository: jest.fn().mockReturnValue({
          existsBy: jest.fn().mockResolvedValue(false),
          findOne: jest.fn().mockResolvedValue(null),
        }),
      };
      const authService = { verifyPin: jest.fn().mockResolvedValue(true) };
      return new SexyyoTransactionService(
        accountRepo as any,
        {} as any,
        dataSource as any,
        authService as any,
      );
    };

    // With $85 locked out of $100, withdrawing $50 must fail (only $15 withdrawable)
    const lockedSvc = makeTxService([activeHold]);
    await expect(
      lockedSvc.withdraw(3, {
        amount: 50,
        currency: Currency.USD,
        pin: "135790",
        destination_type: "bank",
        bank_name: "Lead Bank",
        account_name: "Club Host",
        destination_account: "1234567890",
      } as any),
    ).rejects.toThrow(BadRequestException);

    // With $85 locked out of $100, withdrawing $15 (the unlocked portion) succeeds
    const unlockedPortionSvc = makeTxService([activeHold]);
    const res1 = await unlockedPortionSvc.withdraw(3, {
      amount: 15,
      currency: Currency.USD,
      pin: "135790",
      destination_type: "bank",
      bank_name: "Lead Bank",
      account_name: "Club Host",
      destination_account: "1234567890",
    } as any);
    expect(res1.success).toBe(true);

    // Once hold expires (no active holds returned), withdrawing $100 succeeds
    const expiredHoldSvc = makeTxService([]);
    const res2 = await expiredHoldSvc.withdraw(3, {
      amount: 100,
      currency: Currency.USD,
      pin: "135790",
      destination_type: "bank",
      bank_name: "Lead Bank",
      account_name: "Club Host",
      destination_account: "1234567890",
    } as any);
    expect(res2.success).toBe(true);
  });

  it("blocks P2P transfer of locked listing payouts while allowing transfer of deposited/transferred funds", async () => {
    const senderAccount = {
      id: 12,
      user_id: 3,
      account_number: "2000000003",
      account_name: "Club Host",
      currency: Currency.USD,
      type: AccountTypes.SAVING,
      balance: 185, // $100 deposited/transferred + $85 locked from listing
      is_restricted: false,
    };
    const recipientAccount = {
      id: 22,
      user_id: 4,
      account_number: "2000000004",
      account_name: "Friend Wallet",
      currency: Currency.USD,
      type: AccountTypes.SAVING,
      balance: 0,
      is_restricted: false,
    };
    const activeHold = {
      id: 1,
      user_id: 3,
      currency: Currency.USD,
      amount: 85,
      release_at: new Date(Date.now() + 7 * 86_400_000),
      released: false,
    };

    const makeTransferService = () => {
      const senderCopy = { ...senderAccount };
      const recipientCopy = { ...recipientAccount };
      const queryRunner = {
        connect: jest.fn(),
        startTransaction: jest.fn(),
        commitTransaction: jest.fn(),
        rollbackTransaction: jest.fn(),
        release: jest.fn(),
        manager: {
          findOne: jest.fn().mockImplementation(async (_entity, opts: any) => {
            if (opts?.where?.user_id === 3) return senderCopy;
            if (opts?.where?.id === 22) return recipientCopy;
            if (opts?.where?.id === 4) return { id: 4, is_restricted: false };
            return null;
          }),
          find: jest.fn().mockResolvedValue([activeHold]),
          save: jest.fn(async (_e, v) => v),
          create: jest.fn((_e, v) => v),
        },
      };
      const accountRepo = {
        findOne: jest.fn().mockResolvedValue(recipientCopy),
      };
      const dataSource = {
        createQueryRunner: jest.fn().mockReturnValue(queryRunner),
        getRepository: jest.fn().mockReturnValue({
          existsBy: jest.fn().mockResolvedValue(false),
          findOne: jest.fn().mockResolvedValue(null),
        }),
      };
      const authService = { verifyPin: jest.fn().mockResolvedValue(true) };
      return new SexyyoTransactionService(
        accountRepo as any,
        {} as any,
        dataSource as any,
        authService as any,
      );
    };

    // Attempting to transfer $150 dips into the $85 locked listing payout -> blocked
    const svc1 = makeTransferService();
    await expect(
      svc1.transfer(3, {
        recipient_account_number: "2000000004",
        amount: 150,
        currency: Currency.USD,
        pin: "135790",
      } as any),
    ).rejects.toThrow("locked from listing payouts");

    // Transferring $100 (non-listing deposited/transferred funds) succeeds
    const svc2 = makeTransferService();
    const res = await svc2.transfer(3, {
      recipient_account_number: "2000000004",
      amount: 100,
      currency: Currency.USD,
      pin: "135790",
    } as any);
    expect(res.success).toBe(true);
    expect(res.new_balance).toBe(85);
  });

  it("routes 15% hangaut checkout commission directly to henrychuks060@gmail.com", async () => {
    const session = {
      id: "sess_henry_comm",
      merchant_slug: "hangaut",
      merchant_order_id: "party_henry_1",
      usd_amount_minor: 10000,
      description: "Rooftop Mixer",
      items: [{ name: "Ticket", quantity: 1 }],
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
      owner_id: 2, // different owner_id on merchant row
    } as Merchant;
    const hostUser = { id: 3, email: "host@pedxo.com" };
    const henryUser = { id: 99, email: "henrychuks060@gmail.com" };

    const payerAccount = { id: 11, user_id: 1, balance: 200, is_restricted: false, account_name: "Ada", account_number: "2000000001" };
    const hostAccount = { id: 12, user_id: 3, balance: 0, is_restricted: false, account_name: "Club Host", account_number: "2000000003" };
    const henryAccount = { id: 14, user_id: 99, balance: 10, is_restricted: false, account_name: "Henry Chuks", account_number: "2000000099" };

    const userRepo = {
      findOne: jest.fn(async ({ where }: any) => {
        if (where?.email === "henrychuks060@gmail.com") return henryUser;
        return null;
      }),
    };
    const manager = {
      findOne: jest
        .fn()
        .mockResolvedValueOnce(session)
        .mockResolvedValueOnce(hostUser),
      findOneByOrFail: jest.fn().mockResolvedValue(merchant),
      find: jest.fn().mockResolvedValue([payerAccount, hostAccount, henryAccount]),
      save: jest.fn(),
      insert: jest.fn(),
    };
    const database = {
      transaction: jest.fn((cb) => cb(manager)),
      getRepository: jest.fn().mockReturnValue(userRepo),
    };
    const checkout = new MerchantCheckoutService(
      database as never,
      undefined as never,
      { verifyPin: jest.fn().mockResolvedValue(true) } as never,
      undefined as never,
    );

    const res = await checkout.pay(
      { id: 1, email: "ada@pedxo.com", email_verified: true } as never,
      "sess_henry_comm",
      { currency: Currency.USD, pin: "135790" },
    );

    expect(res.status).toBe("paid");
    expect(payerAccount.balance).toBe(100);
    expect(hostAccount.balance).toBe(85);
    expect(henryAccount.balance).toBe(25); // 10 + 15 (15% commission)
  });
});
