import { BadRequestException } from "@nestjs/common";
import { AccountTypes, Currency } from "src/modules/account/dto/account.dto";
import { Account } from "src/modules/account/entities/account.entity";
import { Transactions } from "src/modules/transactions/entities/transaction.entity";
import {
  TransactionStatus,
  TransactionTypes,
} from "src/modules/transactions/transactionEnum/transaction.enum";
import { SexyyoAdminService } from "./sexyyo-admin.service";
import { SexyyoTransactionService } from "./sexyyo-transaction.service";

describe("Admin Top-Up Fix & Strict-Balance Double-Confirmed Refunds", () => {
  it("depositTopUp creates pool account with safe 50M balance and sets currency on both transaction rows", async () => {
    const userAccount: any = {
      id: 1,
      user_id: 10,
      account_number: "7108110828",
      account_name: "Wizzy Boat",
      currency: Currency.NGN,
      type: AccountTypes.SAVING,
      balance: 89500,
      is_restricted: false,
    };
    const poolAccount: any = {
      id: 2,
      account_number: "9123456789",
      account_name: "Pedxo NGN Settlement Pool",
      currency: Currency.NGN,
      type: AccountTypes.POOL,
      balance: 50000000,
    };
    let createdPool: any = null;
    const savedTrx: any[] = [];

    const accountRepo = {
      findOne: jest.fn(async ({ where }: any) => {
        if (where?.type === AccountTypes.POOL) return createdPool;
        if (where?.account_number === "9123456789") return null;
        return null;
      }),
      create: jest.fn((d: any) => ({ ...d })),
      save: jest.fn(async (d: any) => {
        createdPool = { ...poolAccount, ...d, id: 2 };
        return createdPool;
      }),
    };

    const manager = {
      findOne: jest.fn(async (_entity: any, opts: any) => {
        if (opts?.where?.account_number === "7108110828") return userAccount;
        if (opts?.where?.id === 2) return createdPool;
        return null;
      }),
      save: jest.fn(async (entity: any, payload: any) => {
        if (entity === Transactions) {
          savedTrx.push(...(Array.isArray(payload) ? payload : [payload]));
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
      getRepository: jest.fn(),
    };

    const txService = new SexyyoTransactionService(
      accountRepo as any,
      {} as any,
      dataSource as any,
      {} as any,
    );

    const res = await txService.depositTopUp({
      account_number: "7108110828",
      currency: Currency.NGN,
      amount: 10500,
    });

    expect(res.success).toBe(true);
    expect(res.balance).toBe(100000);
    expect(createdPool.balance).toBeLessThanOrEqual(50000000);
    expect(savedTrx).toHaveLength(2);
    expect(savedTrx[0].currency).toBe(Currency.NGN);
    expect(savedTrx[1].currency).toBe(Currency.NGN);
  });

  it("requires reconfirmation, blocks refund if refunding user lacks balance, and debits/credits when sufficient", async () => {
    const refundingAccount: any = {
      id: 11,
      user_id: 21,
      account_number: "3000000001",
      account_name: "Refunding User",
      currency: Currency.USD,
      type: AccountTypes.SAVING,
      balance: 40,
    };
    const fundeeAccount: any = {
      id: 12,
      user_id: 22,
      account_number: "3000000002",
      account_name: "Fundee Recipient",
      currency: Currency.USD,
      type: AccountTypes.SAVING,
      balance: 10,
    };

    const originalTrx: any = {
      id: 501,
      account_number: "3000000001",
      currency: Currency.USD,
      type: TransactionTypes.DEPOSIT,
      status: TransactionStatus.SUCCESSFUL,
      amount: 100,
      payment_ref: "TRF-100",
      ini_reference: "TRF-100",
      initiator_name: "Fundee Recipient",
      initiator_accountNumber: "3000000002",
      recipient_name: "Refunding User",
      recipient_accountNumber: "3000000001",
    };

    const reversalRows: any[] = [];
    const trxRepo = {
      findOne: jest.fn(async ({ where }: any) => {
        if (where?.id === 501) return originalTrx;
        if (where?.type === TransactionTypes.REVERSAL) {
          return reversalRows.length ? reversalRows[0] : null;
        }
        return null;
      }),
    };

    const manager = {
      find: jest.fn(async (entity: any) => {
        if (entity === Account) return [refundingAccount, fundeeAccount];
        return [];
      }),
      save: jest.fn(async (entity: any, payload: any) => {
        if (entity === Transactions) {
          reversalRows.push(...(Array.isArray(payload) ? payload : [payload]));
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

    const adminService = new SexyyoAdminService(
      {} as any,
      {} as any,
      {} as any,
      trxRepo as any,
      {} as any,
      {} as any,
      {
        createQueryRunner: jest.fn(() => queryRunner),
        getRepository: jest.fn(),
      } as any,
    );

    // 1. Must reject without reconfirmation
    await expect(
      adminService.refundTransaction(1, 501, { confirmed: false }),
    ).rejects.toThrow(BadRequestException);

    // 2. Must reject when refunding user only has 40 USD vs 100 USD required
    await expect(
      adminService.refundTransaction(1, 501, {
        confirmed: true,
        reason: "Customer dispute",
      }),
    ).rejects.toThrow(BadRequestException);
    expect(refundingAccount.balance).toBe(40);
    expect(fundeeAccount.balance).toBe(10);

    // 3. Top up refunding user to 150 USD and execute refund
    refundingAccount.balance = 150;
    const ok = await adminService.refundTransaction(1, 501, {
      confirmed: true,
      reason: "Customer dispute",
    });

    expect(ok.success).toBe(true);
    expect(refundingAccount.balance).toBe(50);
    expect(fundeeAccount.balance).toBe(110);
    expect(reversalRows).toHaveLength(2);
    expect(reversalRows[0].currency).toBe(Currency.USD);

    // 4. Duplicate refund must be blocked
    await expect(
      adminService.refundTransaction(1, 501, { confirmed: true }),
    ).rejects.toThrow(BadRequestException);
  });
});
