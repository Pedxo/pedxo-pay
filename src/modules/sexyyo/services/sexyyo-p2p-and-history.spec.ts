import { Currency, AccountTypes } from "src/modules/account/dto/account.dto";
import { TransactionStatus, TransactionTypes } from "src/modules/transactions/transactionEnum/transaction.enum";
import { SexyyoTransactionService } from "./sexyyo-transaction.service";

describe("Pedxo-to-Pedxo transfers, beneficiaries & transaction history categorization", () => {
  it("transfers $5,000 from $40,000 USD wallet to another Pedxo user's USD wallet ($35,000 / $5,000)", async () => {
    const senderAccount: any = {
      id: 1,
      user_id: 101,
      account_number: "1000000101",
      account_name: "Alice Sender",
      currency: Currency.USD,
      type: AccountTypes.SAVING,
      balance: 40000,
      is_restricted: false,
    };
    const recipientAccount: any = {
      id: 2,
      user_id: 202,
      account_number: "1000000202",
      account_name: "Bob Recipient",
      currency: Currency.USD,
      type: AccountTypes.SAVING,
      balance: 0,
      is_restricted: false,
    };

    const accountRepo = {
      findOne: jest.fn().mockImplementation(async ({ where }: any) => {
        if (where?.account_number === "1000000202") return recipientAccount;
        return null;
      }),
    };

    const savedTransactions: any[] = [];
    const manager = {
      findOne: jest.fn().mockImplementation(async (_entity, opts: any) => {
        if (opts?.where?.user_id === 101 && opts?.where?.currency === Currency.USD) {
          return senderAccount;
        }
        if (opts?.where?.id === 2) return recipientAccount;
        if (opts?.where?.id === 202) return { id: 202, is_restricted: false };
        return null;
      }),
      save: jest.fn().mockImplementation(async (_entity, payload) => payload),
      create: jest.fn().mockImplementation((_entity, payload) => {
        savedTransactions.push(payload);
        return payload;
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

    const dataSource = {
      createQueryRunner: () => queryRunner,
      getRepository: jest.fn().mockReturnValue({
        existsBy: jest.fn().mockResolvedValue(false),
        findOne: jest.fn().mockResolvedValue(null),
      }),
    };

    const authService = {
      verifyPin: jest.fn().mockResolvedValue(true),
    };

    const service = new SexyyoTransactionService(
      accountRepo as never,
      {} as never,
      dataSource as never,
      authService as never
    );

    const res = await service.transfer(101, {
      recipient_account_number: "pedxo://transfer?account=1000000202&currency=USD",
      amount: 5000,
      currency: Currency.USD,
      pin: "482715",
    });

    expect(res.success).toBe(true);
    expect(res.new_balance).toBe(35000);
    expect(senderAccount.balance).toBe(35000);
    expect(recipientAccount.balance).toBe(5000);
    expect(savedTransactions).toHaveLength(2);
    expect(savedTransactions[0].amount).toBe(-5000);
    expect(savedTransactions[1].amount).toBe(5000);
  });

  it("categorizes CHECKOUT, DEPOSIT, TRANSFER, and PAYOUT accurately in history", async () => {
    const accountRepo = {
      find: jest.fn().mockResolvedValue([
        { account_number: "1000000101", currency: Currency.USD },
        { account_number: "1000000102", currency: Currency.EUR },
      ]),
    };

    const rows = [
      {
        id: 1,
        account_number: "1000000101",
        payment_ref: "DEP-111",
        amount: 40000,
        opening_balance: 0,
        closing_balance: 40000,
        type: TransactionTypes.DEPOSIT,
        status: TransactionStatus.SUCCESSFUL,
        narration: "Wallet top-up deposit of USD 40000",
        description: "Deposit credited",
        ini_reference: "DEP-111",
        created_at: new Date(),
      },
      {
        id: 2,
        account_number: "1000000101",
        payment_ref: "TRF-222",
        amount: -5000,
        opening_balance: 40000,
        closing_balance: 35000,
        type: TransactionTypes.PAYOUT,
        status: TransactionStatus.SUCCESSFUL,
        narration: "Transfer to Bob",
        description: "Transfer of USD 5000 to Bob",
        ini_reference: "TRF-222",
        created_at: new Date(),
      },
      {
        id: 3,
        account_number: "1000000102",
        payment_ref: "CHK-333",
        amount: -120,
        opening_balance: 500,
        closing_balance: 380,
        type: TransactionTypes.PAYOUT,
        status: TransactionStatus.SUCCESSFUL,
        narration: "Checkout with Hangaut",
        description: "VIP Ticket (order 1)",
        ini_reference: "CHK-333",
        created_at: new Date(),
      },
      {
        id: 4,
        account_number: "1000000101",
        payment_ref: "WTH-444",
        amount: -200,
        opening_balance: 35000,
        closing_balance: 34800,
        type: TransactionTypes.PAYOUT,
        status: TransactionStatus.SUCCESSFUL,
        narration: "Withdrawal payout",
        description: "Payout of USD 200 to Lead Bank",
        ini_reference: "WTH-444",
        created_at: new Date(),
      },
    ];

    const trxRepo = {
      findAndCount: jest.fn().mockResolvedValue([rows, 4]),
    };

    const dataSource = {
      getRepository: jest.fn().mockReturnValue({ findBy: jest.fn().mockResolvedValue([]) }),
    };

    const service = new SexyyoTransactionService(
      accountRepo as never,
      trxRepo as never,
      dataSource as never,
      {} as never
    );

    const history = await service.getUserTransactionHistory(101, 50, 0);
    expect(history.items.map((i: any) => i.category)).toEqual([
      "DEPOSIT",
      "TRANSFER",
      "CHECKOUT",
      "PAYOUT",
    ]);
    expect(history.items[2].currency).toBe(Currency.EUR);
  });

  it("allows merchant owner accounts (e.g. henrychuks060@gmail.com) to send and receive P2P transfers", async () => {
    const merchantOwnerWallet: any = {
      id: 1,
      user_id: 50,
      account_number: "5000000001",
      account_name: "Henry Chuks",
      currency: Currency.NGN,
      type: AccountTypes.SAVING,
      balance: 25000,
      is_restricted: false,
    };
    const hostWallet: any = {
      id: 2,
      user_id: 60,
      account_number: "6000000001",
      account_name: "Unlinked Host",
      currency: Currency.NGN,
      type: AccountTypes.SAVING,
      balance: 0,
      is_restricted: false,
    };

    const accountRepo = {
      findOne: jest.fn(async ({ where }: any) => {
        if (where?.account_number === "6000000001") return hostWallet;
        if (where?.account_number === "5000000001") return merchantOwnerWallet;
        return null;
      }),
    };

    const manager = {
      find: jest.fn(async () => [merchantOwnerWallet]),
      findOne: jest.fn(async (_entity: any, opts: any) => {
        if (opts?.where?.user_id === 50) return merchantOwnerWallet;
        if (opts?.where?.id === 2) return hostWallet;
        if (opts?.where?.id === 60) return { id: 60, is_restricted: false };
        return null;
      }),
      save: jest.fn(async (_entity: any, payload: any) => payload),
      create: jest.fn((_entity: any, payload: any) => payload),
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
      createQueryRunner: () => queryRunner,
      getRepository: jest.fn().mockReturnValue({
        findOne: jest.fn().mockResolvedValue(null),
      }),
    };

    const service = new SexyyoTransactionService(
      accountRepo as never,
      {} as never,
      dataSource as never,
      { verifyPin: jest.fn().mockResolvedValue(true) } as never
    );

    const lookupMerchant = await service.lookupRecipient("5000000001", Currency.NGN);
    expect(lookupMerchant.found).toBe(true);

    const sendRes = await service.transfer(50, {
      recipient_account_number: "6000000001",
      amount: 10000,
      currency: Currency.NGN,
      pin: "482715",
    });

    expect(sendRes.success).toBe(true);
    expect(merchantOwnerWallet.balance).toBe(15000);
    expect(hostWallet.balance).toBe(10000);
  });
});
