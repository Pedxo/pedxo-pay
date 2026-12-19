import { AccountTypes, Currency } from "../../account/dto/account.dto";
import { Account } from "../../account/entities/account.entity";
import { Transactions } from "../../transactions/entities/transaction.entity";
import { Beneficiary } from "../entities/beneficiary.entity";
import { randomizeSequentialSavingAccounts } from "./randomize-account-numbers";

describe("randomizeSequentialSavingAccounts", () => {
  it("updates only sequential SAVING accounts and rewrites Account, Transactions, and Beneficiary in one transaction", async () => {
    const accounts = [
      { id: 1, account_number: "1000000001", type: AccountTypes.SAVING, currency: Currency.NGN },
      { id: 2, account_number: "1000000002", type: AccountTypes.SAVING, currency: Currency.EUR },
      { id: 3, account_number: "9000000001", type: AccountTypes.POOL, currency: Currency.NGN },
      { id: 4, account_number: "4829103847", type: AccountTypes.SAVING, currency: Currency.USD },
    ];

    const manager = {
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };

    const dataSource = {
      getRepository: jest.fn().mockReturnValue({
        find: jest.fn().mockResolvedValue(accounts),
      }),
      transaction: jest.fn(async (cb) => cb(manager)),
    };

    const result = await randomizeSequentialSavingAccounts(dataSource as any);

    expect(result.scanned).toBe(4);
    expect(result.updated).toBe(2);
    expect(result.mappings).toHaveLength(2);

    const newNumbers = result.mappings.map((m) => m.newAccountNumber);
    expect(new Set(newNumbers).size).toBe(2);
    for (const m of result.mappings) {
      expect(["1000000001", "1000000002"]).toContain(m.oldAccountNumber);
      expect(m.newAccountNumber).toMatch(/^[2-8]\d{9}$/);
    }

    expect(dataSource.transaction).toHaveBeenCalledTimes(1);
    for (const m of result.mappings) {
      expect(manager.update).toHaveBeenCalledWith(
        Account,
        { id: m.id },
        { account_number: m.newAccountNumber }
      );
      expect(manager.update).toHaveBeenCalledWith(
        Transactions,
        { account_number: m.oldAccountNumber },
        { account_number: m.newAccountNumber }
      );
      expect(manager.update).toHaveBeenCalledWith(
        Transactions,
        { initiator_accountNumber: m.oldAccountNumber },
        { initiator_accountNumber: m.newAccountNumber }
      );
      expect(manager.update).toHaveBeenCalledWith(
        Transactions,
        { recipient_accountNumber: m.oldAccountNumber },
        { recipient_accountNumber: m.newAccountNumber }
      );
      expect(manager.update).toHaveBeenCalledWith(
        Beneficiary,
        { recipient_account_number: m.oldAccountNumber },
        { recipient_account_number: m.newAccountNumber }
      );
    }
    expect(manager.update).toHaveBeenCalledTimes(10);
  });

  it("performs zero writes in dryRun mode and is a no-op when no sequential accounts remain", async () => {
    const accounts = [
      { id: 1, account_number: "1000000001", type: AccountTypes.SAVING, currency: Currency.NGN },
      { id: 2, account_number: "4829103847", type: AccountTypes.SAVING, currency: Currency.USD },
    ];
    const findMock = jest
      .fn()
      .mockResolvedValueOnce(accounts)
      .mockResolvedValueOnce([
        { id: 1, account_number: "3829104721", type: AccountTypes.SAVING, currency: Currency.NGN },
        { id: 2, account_number: "4829103847", type: AccountTypes.SAVING, currency: Currency.USD },
      ]);

    const dataSource = {
      getRepository: jest.fn().mockReturnValue({ find: findMock }),
      transaction: jest.fn(),
    };

    const dryRes = await randomizeSequentialSavingAccounts(dataSource as any, { dryRun: true });
    expect(dryRes.updated).toBe(0);
    expect(dryRes.mappings).toHaveLength(1);
    expect(dataSource.transaction).not.toHaveBeenCalled();

    const noopRes = await randomizeSequentialSavingAccounts(dataSource as any);
    expect(noopRes.updated).toBe(0);
    expect(noopRes.mappings).toHaveLength(0);
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });
});
