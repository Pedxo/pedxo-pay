import { BadRequestException } from "@nestjs/common";
import { AccountTypes, Currency } from "src/modules/account/dto/account.dto";
import { User } from "src/modules/account/entities/user.entity";
import { NigerianBanksService } from "./nigerian-banks.service";
import { SexyyoTransactionService } from "./sexyyo-transaction.service";

describe("NigerianBanksService & Withdrawal Admin Settlement Alerts", () => {
  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.PAYSTACK_SECRET_KEY;
    delete process.env.FLUTTERWAVE_SECRET_KEY;
    delete process.env.NUBAN_API_KEY;
  });

  it("lists Nigerian banks including major commercial and fintech banks", async () => {
    const svc = new NigerianBanksService();
    const origFetch = global.fetch;
    global.fetch = jest.fn().mockRejectedValue(new Error("offline")) as any;
    try {
      const banks = await svc.listNigerianBanks();
      expect(banks.length).toBeGreaterThanOrEqual(30);
      expect(banks.some((b) => b.name.includes("Guaranty Trust Bank") && b.code === "058")).toBe(true);
      expect(banks.some((b) => b.name.includes("Moniepoint") && b.code === "50515")).toBe(true);
      expect(banks.some((b) => b.name.includes("OPay") && b.code === "999992")).toBe(true);
      expect(banks.some((b) => b.name.includes("Kuda") && b.code === "50211")).toBe(true);
    } finally {
      global.fetch = origFetch;
    }
  });

  it("resolves account holder name via Paystack when PAYSTACK_SECRET_KEY is configured, and falls back to manual when unset", async () => {
    const svc = new NigerianBanksService();
    const origFetch = global.fetch;

    // 1. Without any key -> requires_manual_name: true
    global.fetch = jest.fn().mockRejectedValue(new Error("offline")) as any;
    try {
      const manual = await svc.resolveAccount("0123456789", "058");
      expect(manual.resolved).toBe(false);
      expect(manual.requires_manual_name).toBe(true);
      expect(manual.bank_name).toContain("Guaranty Trust Bank");

      // 2. Invalid NUBAN throws BadRequestException
      await expect(svc.resolveAccount("12345", "058")).rejects.toThrow(BadRequestException);

      // 3. With PAYSTACK_SECRET_KEY -> resolves account_name
      process.env.PAYSTACK_SECRET_KEY = "sk_test_mock";
      global.fetch = jest.fn(async (url: any) => {
        if (String(url).includes("/bank/resolve")) {
          return {
            ok: true,
            json: async () => ({
              status: true,
              data: { account_number: "0123456789", account_name: "VICTOR CHUKWUMA" },
            }),
          } as any;
        }
        return {
          ok: true,
          json: async () => ({
            status: true,
            data: [{ name: "Guaranty Trust Bank (GTBank)", code: "058", slug: "gtb" }],
          }),
        } as any;
      }) as any;

      const resolved = await svc.resolveAccount("0123456789", "058");
      expect(resolved.resolved).toBe(true);
      expect(resolved.account_name).toBe("VICTOR CHUKWUMA");
      expect(resolved.provider).toBe("paystack");
    } finally {
      global.fetch = origFetch;
    }
  });

  it("debits NGN wallet, resolves bank account name, and emails victor@pedxo.com and bookvikxx@gmail.com", async () => {
    const userAccount: any = {
      id: 1,
      user_id: 7,
      account_number: "5137956576",
      account_name: "Victor Chukwuma",
      currency: Currency.NGN,
      type: AccountTypes.SAVING,
      balance: 62850,
      is_restricted: false,
    };
    const poolAccount: any = {
      id: 99,
      account_number: "9000000001",
      account_name: "Pedxo NGN Settlement Pool",
      currency: Currency.NGN,
      type: AccountTypes.POOL,
      balance: 1000000,
    };

    const queryRunner = {
      connect: jest.fn(),
      startTransaction: jest.fn(),
      commitTransaction: jest.fn(),
      rollbackTransaction: jest.fn(),
      release: jest.fn(),
      manager: {
        findOne: jest
          .fn()
          .mockResolvedValueOnce(userAccount)
          .mockResolvedValueOnce(poolAccount),
        find: jest.fn().mockResolvedValue([]),
        save: jest.fn(async (_e, v) => v),
        create: jest.fn((_e, v) => v),
      },
    };

    const userRepo = {
      findOne: jest.fn(async () => ({
        id: 7,
        first_name: "Victor",
        last_name: "Chukwuma",
        email: "customer@pedxo.com",
      })),
    };

    const dataSource = {
      createQueryRunner: jest.fn(() => queryRunner),
      getRepository: jest.fn((entity: any) => {
        if (entity === User) return userRepo;
        return { findOne: jest.fn().mockResolvedValue(null) };
      }),
    };

    const accountRepo = {
      findOne: jest.fn().mockResolvedValue(poolAccount),
    };

    const mailService = {
      sendTransactionReceiptEmail: jest.fn().mockResolvedValue({ sent: true }),
      sendWithdrawalAdminAlertEmail: jest.fn().mockResolvedValue({ sent: true }),
    };

    const nigerianBanksService = {
      resolveAccount: jest.fn().mockResolvedValue({
        resolved: true,
        account_number: "0123456789",
        account_name: "VICTOR CHUKWUMA",
        bank_code: "058",
        bank_name: "Guaranty Trust Bank (GTBank)",
        provider: "paystack",
      }),
    };

    const txService = new SexyyoTransactionService(
      accountRepo as any,
      {} as any,
      dataSource as any,
      { verifyPin: jest.fn().mockResolvedValue(true) } as any,
      mailService as any,
      undefined,
      nigerianBanksService as any,
    );

    const res = await txService.withdraw(7, {
      currency: Currency.NGN,
      amount: 10000,
      destination_type: "bank",
      destination_account: "0123456789",
      bank_name: "Guaranty Trust Bank (GTBank)",
      bank_code: "058",
      pin: "135790",
    } as any);

    await new Promise((r) => setTimeout(r, 15));

    expect(res.success).toBe(true);
    expect(res.account_name).toBe("VICTOR CHUKWUMA");
    expect(userAccount.balance).toBe(52850);
    expect(mailService.sendTransactionReceiptEmail).toHaveBeenCalledTimes(1);
    expect(mailService.sendWithdrawalAdminAlertEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        toEmails: ["victor@pedxo.com", "bookvikxx@gmail.com"],
        accountNumber: "0123456789",
        accountHolderName: "VICTOR CHUKWUMA",
        bankName: "Guaranty Trust Bank (GTBank)",
        bankCode: "058",
        nameVerified: true,
        amountFormatted: "10,000.00 NGN",
        reference: res.reference,
      }),
    );
  });

  it("debits GBP/USD/EUR bank withdrawal, records payout, emails user 1-2 days notice and alerts admin emails", async () => {
    const userAccount: any = {
      id: 12,
      user_id: 8,
      currency: Currency.GBP,
      type: "saving",
      account_number: "42498509",
      account_name: "Ada Obi",
      balance: 500,
      is_restricted: false,
    };
    const poolAccount: any = {
      id: 98,
      user_id: 1,
      currency: Currency.GBP,
      type: "pool",
      account_number: "0000000002",
      balance: 0,
    };
    const savedTrxs: any[] = [];
    const manager = {
      findOne: jest.fn(async (_entity: any, opts: any) => {
        if (opts?.where?.id === 98) return poolAccount;
        return userAccount;
      }),
      find: jest.fn(async () => []),
      save: jest.fn(async (_entity: any, doc: any) => doc),
      create: jest.fn((_entity: any, data: any) => {
        savedTrxs.push(data);
        return data;
      }),
    };
    const queryRunner = {
      connect: jest.fn(),
      startTransaction: jest.fn(),
      commitTransaction: jest.fn(),
      rollbackTransaction: jest.fn(),
      release: jest.fn(),
      manager,
    };
    const userRepo = {
      findOne: jest.fn().mockResolvedValue({
        id: 8,
        email: "ada@example.com",
        first_name: "Ada",
        last_name: "Obi",
      }),
    };
    const dataSource = {
      createQueryRunner: jest.fn(() => queryRunner),
      getRepository: jest.fn((entity: any) => {
        if (entity === User) return userRepo;
        return { findOne: jest.fn().mockResolvedValue(null) };
      }),
    };
    const mailService = {
      sendTransactionReceiptEmail: jest.fn().mockResolvedValue({ sent: true }),
      sendWithdrawalAdminAlertEmail: jest.fn().mockResolvedValue({ sent: true }),
    };

    const txService = new SexyyoTransactionService(
      { findOne: jest.fn().mockResolvedValue(poolAccount) } as any,
      {} as any,
      dataSource as any,
      { verifyPin: jest.fn().mockResolvedValue(true) } as any,
      mailService as any,
    );

    const res = await txService.withdraw(8, {
      currency: Currency.GBP,
      amount: 120,
      destination_type: "bank",
      destination_account: "12345678",
      bank_name: "Barclays Bank",
      account_name: "Ada Obi",
      routing_number: "20-00-00",
      pin: "135790",
    } as any);

    await new Promise((r) => setTimeout(r, 15));

    expect(res.success).toBe(true);
    expect(res.estimated_arrival).toBe("1-2 business days");
    expect(userAccount.balance).toBe(380);
    expect(savedTrxs).toHaveLength(1);
    expect(savedTrxs[0].amount).toBe(-120);
    expect(mailService.sendTransactionReceiptEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        toEmail: "ada@example.com",
        statusLabel: "Withdrawal Successful",
        note: expect.stringContaining("1 to 2 business days"),
      }),
    );
    expect(mailService.sendWithdrawalAdminAlertEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        toEmails: ["victor@pedxo.com", "bookvikxx@gmail.com"],
        bankName: "Barclays Bank",
        accountNumber: "12345678",
        accountHolderName: "Ada Obi",
        routingNumber: "20-00-00",
        amountFormatted: "120.00 GBP",
      }),
    );
  });
});
