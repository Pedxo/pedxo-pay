import { randomInt } from "crypto";
import { Repository } from "typeorm";
import { AccountTypes, Currency } from "../../account/dto/account.dto";
import { Account } from "../../account/entities/account.entity";

export function generateRandomAccountNumber(): string {
  return randomInt(2_000_000_000, 9_000_000_000).toString();
}

export function isSequentialSavingAccountNumber(accountNumber: string): boolean {
  return /^1000\d{6}$/.test(String(accountNumber || "").trim());
}

export function isDuplicateKeyError(error: any): boolean {
  const code = String(error?.code || error?.driverError?.code || "");
  if (
    code === "ER_DUP_ENTRY" ||
    code === "23505" ||
    code === "SQLITE_CONSTRAINT"
  ) {
    return true;
  }
  const msg = String(error?.message || "");
  return /duplicate|unique/i.test(msg);
}

export async function createSavingWalletWithUniqueNumber(
  accountRepo: Pick<Repository<Account>, "create" | "save"> &
    Partial<Pick<Repository<Account>, "findOne">>,
  params: {
    user_id: number;
    account_name: string;
    currency: Currency | string;
    balance?: number;
  },
  maxAttempts = 10
): Promise<Account> {
  let lastError: unknown;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const accountNumber = generateRandomAccountNumber();

    if (typeof accountRepo.findOne === "function") {
      const existing = await accountRepo.findOne({
        where: { account_number: accountNumber },
        select: { id: true },
      });
      if (existing) {
        continue;
      }
    }

    const newAccount = accountRepo.create({
      user_id: params.user_id,
      account_name: params.account_name,
      account_number: accountNumber,
      currency: params.currency,
      type: AccountTypes.SAVING,
      balance: params.balance ?? 0.0,
    });

    try {
      return await accountRepo.save(newAccount);
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        lastError = error;
        continue;
      }
      throw error;
    }
  }

  throw (
    lastError ||
    new Error("Unable to allocate a unique wallet account number.")
  );
}
