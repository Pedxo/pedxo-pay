import {
  BadRequestException,
  UnauthorizedException,
} from "@nestjs/common";
import * as bcrypt from "bcrypt";
import { Currency } from "src/modules/account/dto/account.dto";
import { Account } from "src/modules/account/entities/account.entity";
import { User } from "src/modules/account/entities/user.entity";
import { Transactions } from "src/modules/transactions/entities/transaction.entity";
import { FxConversionQuote } from "../entities/fx-conversion-quote.entity";
import { WalletSettlementHold } from "../entities/settlement-hold.entity";
import { SexyyoAuthService } from "./sexyyo-auth.service";
import { SexyyoTransactionService } from "./sexyyo-transaction.service";
import { SexyyoWalletService } from "./sexyyo-wallet.service";

describe("FX Conversion, Profile/KYC, USDT Deposit & Credential Verification", () => {
  it("verifies user credentials for linking and rejects wrong password or unverified user", async () => {
    const hashed = await bcrypt.hash("StrongPass!1", 10);
    const verifiedUser: any = {
      id: 11,
      email: "host@pedxo.com",
      password: hashed,
      first_name: "Host",
      last_name: "User",
      email_verified: true,
      is_restricted: false,
      accounts: [],
    };
    const userRepo = {
      findOne: jest.fn(async ({ where }: any) => {
        if (where?.email === "host@pedxo.com") return verifiedUser;
        return null;
      }),
    };
    const accountRepo = {
      find: jest.fn(async () => [
        { currency: Currency.NGN },
        { currency: Currency.USD },
        { currency: Currency.GBP },
        { currency: Currency.EUR },
        { currency: Currency.USDT },
        { currency: Currency.USDC },
      ]),
    };

    const prevSync = process.env.PEDXO_MAIN_AUTH_SYNC;
    process.env.PEDXO_MAIN_AUTH_SYNC = "false";
    try {
      const auth = new SexyyoAuthService(
        userRepo as any,
        accountRepo as any,
        { signAsync: jest.fn() } as any,
        {} as any,
      );

      const ok = await auth.verifyUserCredentials("host@pedxo.com", "StrongPass!1");
      expect(ok.email).toBe("host@pedxo.com");

      await expect(
        auth.verifyUserCredentials("host@pedxo.com", "WrongPass!1"),
      ).rejects.toThrow(UnauthorizedException);

      verifiedUser.email_verified = false;
      await expect(
        auth.verifyUserCredentials("host@pedxo.com", "StrongPass!1"),
      ).rejects.toThrow(BadRequestException);
    } finally {
      if (prevSync === undefined) delete process.env.PEDXO_MAIN_AUTH_SYNC;
      else process.env.PEDXO_MAIN_AUTH_SYNC = prevSync;
    }
  });

  it("updates Profile & KYC fields and sets kyc_completed only when all 4 KYC fields are filled", async () => {
    const userState: any = {
      id: 5,
      email: "kyc@pedxo.com",
      first_name: "Victor",
      last_name: "Chukwuma",
      phone_number: null,
      date_of_birth: null,
      residential_address: null,
      country_of_residence: null,
      kyc_completed: false,
      transaction_pin: "hashed",
      email_verified: true,
      is_restricted: false,
      restriction_reason: null,
      created_at: new Date(),
    };
    const userRepo = {
      findOne: jest.fn(async () => ({ ...userState })),
      update: jest.fn(async (_id: number, patch: any) => {
        Object.assign(userState, patch);
      }),
    };
    const auth = new SexyyoAuthService(
      userRepo as any,
      {} as any,
      {} as any,
      {} as any,
    );

    const partial = await auth.updateProfile(5, {
      phone_number: "+2348026234068",
    });
    expect(partial.user.kyc_completed).toBe(false);

    const full = await auth.updateProfile(5, {
      date_of_birth: "2002-03-07",
      residential_address: "Ndiebor ophoke ishike",
      country_of_residence: "Nigeria",
    });
    expect(full.user.kyc_completed).toBe(true);
    expect(full.user.phone_number).toBe("+2348026234068");

    await expect(
      auth.updateProfile(5, { date_of_birth: "2099-01-01" }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      auth.updateProfile(5, { phone_number: "0802623406585555555" }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      auth.updateProfile(5, { phone_number: "+2348026234065855555" }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      auth.updateProfile(5, { residential_address: "dd" }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      auth.updateProfile(5, { country_of_residence: "NotARealCountry" }),
    ).rejects.toThrow(BadRequestException);
  });

  it("creates a 5-min locked FX quote with silent 0.8% spread, credits commission to henrychuks060@gmail.com, and executes conversion without leaking fees", async () => {
    const fromAccount: any = {
      id: 1,
      user_id: 9,
      currency: Currency.USD,
      type: "saving",
      account_number: "1111111111",
      account_name: "Test User",
      balance: 1000,
      is_restricted: false,
    };
    const toAccount: any = {
      id: 2,
      user_id: 9,
      currency: Currency.NGN,
      type: "saving",
      account_number: "2222222222",
      account_name: "Test User",
      balance: 0,
      is_restricted: false,
    };
    const henryUser: any = {
      id: 99,
      email: "henrychuks060@gmail.com",
      first_name: "Henry",
      last_name: "Chuks",
    };
    const henryNgnAccount: any = {
      id: 3,
      user_id: 99,
      currency: Currency.NGN,
      type: "saving",
      account_number: "3333333333",
      account_name: "Henry Chuks",
      balance: 0,
      is_restricted: false,
    };
    const fromPool: any = {
      id: 10,
      currency: Currency.USD,
      type: "pool",
      account_number: "9000000001",
      account_name: "Pedxo USD Settlement Pool",
      balance: 100000,
    };
    const toPool: any = {
      id: 11,
      currency: Currency.NGN,
      type: "pool",
      account_number: "9000000002",
      account_name: "Pedxo NGN Settlement Pool",
      balance: 10000000,
    };

    const quotes = new Map<string, any>();
    const savedTrx: any[] = [];

    const accountRepo = {
      findOne: jest.fn(async ({ where }: any) => {
        if (where?.user_id === 9 && where?.currency === Currency.USD) return fromAccount;
        if (where?.user_id === 9 && where?.currency === Currency.NGN) return toAccount;
        if (where?.type === "pool" && where?.currency === Currency.USD) return fromPool;
        if (where?.type === "pool" && where?.currency === Currency.NGN) return toPool;
        return null;
      }),
    };
    const quoteRepo = {
      create: jest.fn((d: any) => ({ ...d })),
      save: jest.fn(async (q: any) => {
        quotes.set(q.id, q);
        return q;
      }),
      findOne: jest.fn(async ({ where }: any) => quotes.get(where.id) || null),
    };
    const holdRepo = { find: jest.fn(async () => []) };

    const manager = {
      findOne: jest.fn(async (entity: any, opts: any) => {
        if (entity === FxConversionQuote) return quotes.get(opts.where.id) || null;
        if (entity === User && opts?.where?.email === "henrychuks060@gmail.com") return henryUser;
        if (entity === User) return { id: 9, is_restricted: false };
        if (entity === Account && opts?.where?.user_id === 99 && opts?.where?.currency === Currency.NGN) {
          return henryNgnAccount;
        }
        return null;
      }),
      find: jest.fn(async (entity: any, opts: any) => {
        if (entity === Account && opts?.where?.user_id === 9) return [fromAccount, toAccount];
        if (entity === Account && opts?.where?.id) return [fromPool, toPool];
        if (entity === WalletSettlementHold) return [];
        return [];
      }),
      save: jest.fn(async (entity: any, payload: any) => {
        if (entity === Transactions) {
          savedTrx.push(...(Array.isArray(payload) ? payload : [payload]));
        }
        if (entity === FxConversionQuote) {
          quotes.set(payload.id, payload);
        }
        return payload;
      }),
      create: jest.fn((_entity: any, data: any) => ({ ...data })),
    };

    const queryRunner = {
      connect: jest.fn(),
      startTransaction: jest.fn(),
      commitTransaction: jest.fn(),
      rollbackTransaction: jest.fn(),
      release: jest.fn(),
      manager,
    };

    const dataSource = {
      createQueryRunner: jest.fn(() => queryRunner),
      getRepository: jest.fn((entity: any) => {
        if (entity === FxConversionQuote) return quoteRepo;
        if (entity === WalletSettlementHold) return holdRepo;
        return null;
      }),
    };

    const fxService = {
      getLiveUsdRates: jest.fn(async () => ({
        rates: { USD: 1, NGN: 1500, GBP: 0.79, EUR: 0.92, USDT: 1, USDC: 1 },
        updated_at: new Date().toISOString(),
      })),
    };
    const authService = {
      verifyPin: jest.fn(async () => true),
    };

    const txService = new SexyyoTransactionService(
      accountRepo as any,
      {} as any,
      dataSource as any,
      authService as any,
      undefined,
      fxService as any,
    );

    const quoteRes = await txService.createFxQuote(9, {
      from_currency: Currency.USD,
      to_currency: Currency.NGN,
      amount: 100,
    });

    // 100 USD * 1500 * (1 - 0.008) = 148,800 NGN; 0.8% commission = 1,200 NGN
    expect(quoteRes.to_amount).toBe(148800);
    expect((quoteRes as any).fee_amount).toBeUndefined();
    expect((quoteRes as any).fee_bps).toBeUndefined();
    expect(quoteRes.valid_for_seconds).toBe(300);

    const execRes = await txService.executeFxConversion(9, {
      quote_id: quoteRes.quote_id,
      pin: "482910",
    });

    expect(execRes.success).toBe(true);
    expect(fromAccount.balance).toBe(900);
    expect(toAccount.balance).toBe(148800);
    expect(henryNgnAccount.balance).toBe(1200);
    expect(savedTrx).toHaveLength(3);
    expect(savedTrx[0].narration).not.toMatch(/fee|commission|0\.8%/i);
    expect(savedTrx[1].narration).not.toMatch(/fee|commission|0\.8%/i);
    expect(savedTrx[2].account_number).toBe("3333333333");
    expect(savedTrx[2].amount).toBe(1200);
    expect(savedTrx[2].narration).toContain("FX Conversion Commission (0.8%)");

    // Second execution of same quote must fail
    await expect(
      txService.executeFxConversion(9, {
        quote_id: quoteRes.quote_id,
        pin: "482910",
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it("supports USDT and USDC live-rate conversions to fiat and crypto", async () => {
    const usdtAccount: any = {
      id: 1,
      user_id: 9,
      currency: Currency.USDT,
      type: "saving",
      account_number: "4444444444",
      account_name: "Crypto User",
      balance: 200,
      is_restricted: false,
    };
    const accountRepo = {
      findOne: jest.fn(async ({ where }: any) => {
        if (where?.user_id === 9 && where?.currency === Currency.USDT) return usdtAccount;
        return null;
      }),
    };
    const quoteRepo = {
      create: jest.fn((d: any) => ({ ...d })),
      save: jest.fn(async (q: any) => q),
    };
    const dataSource = {
      getRepository: jest.fn((entity: any) => {
        if (entity === FxConversionQuote) return quoteRepo;
        return { find: jest.fn(async () => []) };
      }),
    };
    const fxService = {
      getLiveUsdRates: jest.fn(async () => ({
        rates: { USD: 1, NGN: 1500, GBP: 0.79, EUR: 0.92, USDT: 1.001, USDC: 0.999 },
        updated_at: new Date().toISOString(),
      })),
    };
    const txService = new SexyyoTransactionService(
      accountRepo as any,
      {} as any,
      dataSource as any,
      { verifyPin: jest.fn(async () => true) } as any,
      undefined,
      fxService as any,
    );

    const ratesRes = await txService.getFxRates();
    expect(ratesRes.conversion_rates.USDT.NGN).toBeGreaterThan(0);
    expect(ratesRes.conversion_rates.USDC.EUR).toBeGreaterThan(0);

    const quote = await txService.createFxQuote(9, {
      from_currency: Currency.USDT,
      to_currency: Currency.NGN,
      amount: 100,
    });
    expect(quote.from_currency).toBe(Currency.USDT);
    expect(quote.to_currency).toBe(Currency.NGN);
    expect(quote.to_amount).toBeGreaterThan(140000);
  });

  it("returns BEP20 and TRC20 USDT deposit networks", async () => {
    const walletService = new SexyyoWalletService({} as any);
    const info = await walletService.getDepositInfo(Currency.USDT);
    expect(info.networks).toEqual([
      {
        network: "BEP20",
        address: "0x8890F58360f9958B1bA63205690001a91353c5bf",
      },
      {
        network: "TRC20",
        address: "TVh9hnUCs4XLg6aJ5R2k9A6mqT1JYAEmco",
      },
    ]);
  });
});
