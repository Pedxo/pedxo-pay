import { AccountTypes, Currency } from "../../account/dto/account.dto";
import { createSavingWalletWithUniqueNumber } from "../utils/account-number";
import { SexyyoWalletService } from "./sexyyo-wallet.service";

describe("SexyyoWalletService", () => {
  it("returns all 6 wallets including EUR when already present", async () => {
    const existingAccounts = [
      { id: 1, account_number: "1000000001", account_name: "Victor", currency: Currency.NGN, balance: 1000, is_restricted: false },
      { id: 2, account_number: "1000000002", account_name: "Victor", currency: Currency.USD, balance: 200, is_restricted: false },
      { id: 3, account_number: "1000000003", account_name: "Victor", currency: Currency.GBP, balance: 50, is_restricted: false },
      { id: 4, account_number: "1000000004", account_name: "Victor", currency: Currency.EUR, balance: 75, is_restricted: false },
      { id: 5, account_number: "1000000005", account_name: "Victor", currency: Currency.USDT, balance: 10, is_restricted: false },
      { id: 6, account_number: "1000000006", account_name: "Victor", currency: Currency.USDC, balance: 20, is_restricted: false },
    ];

    const accountRepo = {
      find: jest.fn().mockResolvedValueOnce([...existingAccounts]),
      create: jest.fn(),
      save: jest.fn(),
    };
    const userRepo = { findOne: jest.fn() };

    const service = new SexyyoWalletService(accountRepo as any, userRepo as any);
    const balances = await service.getUserBalances(10);

    expect(balances).toHaveLength(6);
    const eur = balances.find((w) => w.currency === Currency.EUR);
    expect(eur).toEqual({
      id: 4,
      account_number: "1000000004",
      account_name: "Victor",
      currency: Currency.EUR,
      symbol: "€",
      balance: 75,
      locked_balance: 0,
      withdrawable_balance: 75,
      next_release_at: null,
      is_restricted: false,
      restriction_reason: null,
      formatted_balance: "€75.00",
    });
    expect(accountRepo.create).not.toHaveBeenCalled();
  });

  it("auto-provisions a missing EUR wallet with a random 10-digit account number for existing users", async () => {
    const existingAccounts = [
      { id: 1, account_number: "1000000001", account_name: "Victor Chukwuma", currency: Currency.NGN, balance: 0, is_restricted: false },
      { id: 2, account_number: "1000000002", account_name: "Victor Chukwuma", currency: Currency.USD, balance: 0, is_restricted: false },
      { id: 3, account_number: "1000000003", account_name: "Victor Chukwuma", currency: Currency.GBP, balance: 0, is_restricted: false },
      { id: 5, account_number: "1000000005", account_name: "Victor Chukwuma", currency: Currency.USDT, balance: 0, is_restricted: false },
      { id: 6, account_number: "1000000006", account_name: "Victor Chukwuma", currency: Currency.USDC, balance: 0, is_restricted: false },
    ];

    const accountRepo = {
      find: jest.fn().mockResolvedValueOnce([...existingAccounts]),
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((data) => ({ id: 99, ...data })),
      save: jest.fn(async (acc) => acc),
    };
    const userRepo = {
      findOne: jest.fn().mockResolvedValue({
        id: 10,
        first_name: "Victor",
        last_name: "Chukwuma",
        email: "victor@pedxo.com",
      }),
    };

    const service = new SexyyoWalletService(accountRepo as any, userRepo as any);
    const balances = await service.getUserBalances(10);

    expect(accountRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: 10,
        account_name: "Victor Chukwuma",
        account_number: expect.stringMatching(/^[1-9]\d{9}$/),
        currency: Currency.EUR,
        type: AccountTypes.SAVING,
        balance: 0.0,
      })
    );
    expect(accountRepo.save).toHaveBeenCalledTimes(1);

    const eur = balances.find((w) => w.currency === Currency.EUR);
    expect(eur).toMatchObject({
      account_number: expect.stringMatching(/^[1-9]\d{9}$/),
      currency: Currency.EUR,
      symbol: "€",
      balance: 0,
      formatted_balance: "€0.00",
    });
  });

  it("retries on duplicate-key error or pre-existing account number and succeeds", async () => {
    const accountRepo = {
      findOne: jest
        .fn()
        .mockResolvedValueOnce({ id: 1 })
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null),
      create: jest.fn((data) => ({ id: 50, ...data })),
      save: jest
        .fn()
        .mockRejectedValueOnce({ code: "23505", message: "duplicate key value violates unique constraint" })
        .mockImplementationOnce(async (acc) => acc),
    };

    const saved = await createSavingWalletWithUniqueNumber(accountRepo as any, {
      user_id: 22,
      account_name: "Ada Okafor",
      currency: Currency.EUR,
    });

    expect(accountRepo.findOne).toHaveBeenCalledTimes(3);
    expect(accountRepo.save).toHaveBeenCalledTimes(2);
    expect(saved.account_number).toMatch(/^[1-9]\d{9}$/);
  });
});
