import "reflect-metadata";
import { dataSource } from "../../config/typeorm.config";
import { randomizeSequentialSavingAccounts } from "./utils/randomize-account-numbers";

async function main() {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has("--dry-run");
  const includeAllSaving = args.has("--all");

  await dataSource
    .setOptions({ synchronize: false, migrationsRun: false, logging: false })
    .initialize();

  try {
    const result = await randomizeSequentialSavingAccounts(dataSource, {
      dryRun,
      includeAllSaving,
    });
    if (dryRun) {
      process.stdout.write(
        `[dry-run] Scanned ${result.scanned} accounts; ${result.mappings.length} saving wallets would be randomized.\n`
      );
    } else {
      process.stdout.write(
        `Scanned ${result.scanned} accounts, updated ${result.updated} sequential saving wallets.\n`
      );
    }
  } finally {
    await dataSource.destroy();
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : "Failed to randomize wallet account numbers."}\n`
  );
  process.exitCode = 1;
});
