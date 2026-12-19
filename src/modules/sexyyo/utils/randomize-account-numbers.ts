import { DataSource } from "typeorm";
import { AccountTypes } from "../../account/dto/account.dto";
import { Account } from "../../account/entities/account.entity";
import { Transactions } from "../../transactions/entities/transaction.entity";
import { Beneficiary } from "../entities/beneficiary.entity";
import {
  generateRandomAccountNumber,
  isSequentialSavingAccountNumber,
} from "./account-number";

export interface AccountNumberMapping {
  id: number;
  currency: string;
  oldAccountNumber: string;
  newAccountNumber: string;
}

export interface RandomizeAccountsResult {
  scanned: number;
  updated: number;
  mappings: AccountNumberMapping[];
}

function isMissingTableError(error: any): boolean {
  const code = String(error?.code || error?.driverError?.code || "");
  if (code === "ER_NO_SUCH_TABLE" || code === "42P01") {
    return true;
  }
  const msg = String(error?.message || "");
  return /doesn't exist|no such table|does not exist/i.test(msg);
}

export async function randomizeSequentialSavingAccounts(
  dataSource: DataSource,
  options?: { dryRun?: boolean; includeAllSaving?: boolean }
): Promise<RandomizeAccountsResult> {
  const accountRepo = dataSource.getRepository(Account);
  const allAccounts = await accountRepo.find({
    select: { id: true, account_number: true, type: true, currency: true },
    order: { id: "ASC" },
  });

  const usedNumbers = new Set<string>(
    allAccounts.map((acc) => String(acc.account_number || "").trim()).filter(Boolean)
  );

  const targets = allAccounts.filter(
    (acc) =>
      acc.type === AccountTypes.SAVING &&
      (options?.includeAllSaving ||
        isSequentialSavingAccountNumber(acc.account_number))
  );

  if (targets.length === 0) {
    return { scanned: allAccounts.length, updated: 0, mappings: [] };
  }

  const mappings: AccountNumberMapping[] = [];
  for (const acc of targets) {
    let candidate = generateRandomAccountNumber();
    let attempts = 0;
    while (usedNumbers.has(candidate) && attempts < 25) {
      candidate = generateRandomAccountNumber();
      attempts++;
    }
    if (usedNumbers.has(candidate)) {
      throw new Error(
        `Unable to allocate a unique random account number for account id ${acc.id}.`
      );
    }
    usedNumbers.add(candidate);
    mappings.push({
      id: acc.id,
      currency: acc.currency,
      oldAccountNumber: acc.account_number,
      newAccountNumber: candidate,
    });
  }

  if (options?.dryRun) {
    return { scanned: allAccounts.length, updated: 0, mappings };
  }

  await dataSource.transaction(async (manager) => {
    for (const { id, oldAccountNumber, newAccountNumber } of mappings) {
      await manager.update(Account, { id }, { account_number: newAccountNumber });
      await manager.update(
        Transactions,
        { account_number: oldAccountNumber },
        { account_number: newAccountNumber }
      );
      await manager.update(
        Transactions,
        { initiator_accountNumber: oldAccountNumber },
        { initiator_accountNumber: newAccountNumber }
      );
      await manager.update(
        Transactions,
        { recipient_accountNumber: oldAccountNumber },
        { recipient_accountNumber: newAccountNumber }
      );

      try {
        await manager.update(
          Beneficiary,
          { recipient_account_number: oldAccountNumber },
          { recipient_account_number: newAccountNumber }
        );
      } catch (error) {
        if (!isMissingTableError(error)) {
          throw error;
        }
      }
    }
  });

  return {
    scanned: allAccounts.length,
    updated: mappings.length,
    mappings,
  };
}
