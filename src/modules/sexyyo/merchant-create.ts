import "reflect-metadata";
import { createHash, randomBytes } from "node:crypto";
import { dataSource } from "../../config/typeorm.config";
import { AccountTypes } from "../account/dto/account.dto";
import { Account } from "../account/entities/account.entity";
import { User } from "../account/entities/user.entity";
import { Merchant } from "./checkout.entities";
import { parseAllowedCheckoutUrl } from "./utils/checkout-env";
import { createSavingWalletWithUniqueNumber } from "./utils/account-number";
import { USER_WALLET_CURRENCIES, WALLET_CURRENCIES } from "./utils/wallet-currencies";

async function main() {
  const [slug, name, ownerEmail, webhook, ...origins] = process.argv.slice(2);
  if (
    !slug ||
    !/^[a-z0-9-]{1,64}$/.test(slug) ||
    !name?.trim() ||
    name.length > 100 ||
    !ownerEmail ||
    !webhook ||
    !origins.length
  ) {
    throw new Error(
      'Usage: npm run merchant:create -- <slug> "<name>" <owner email> <webhook URL> <allowed return origin> [...]',
    );
  }
  const webhookUrl = parseAllowedCheckoutUrl(webhook);
  const returnOrigins = origins.map((origin) => {
    const url = parseAllowedCheckoutUrl(origin, { requireOriginOnly: true });
    return url.origin;
  });
  await dataSource
    .setOptions({ synchronize: false, migrationsRun: false, logging: false })
    .initialize();
  try {
    const owner = await dataSource
      .getRepository(User)
      .findOneBy({ email: ownerEmail.toLowerCase() });
    if (!owner?.email_verified)
      throw new Error("Create and verify the settlement wallet user first.");
    const accountRepo = dataSource.getRepository(Account);
    const wallets = await accountRepo.findBy({
      user_id: owner.id,
      type: AccountTypes.SAVING,
    });
    const accountName =
      `${owner.first_name || "User"} ${owner.last_name || ""}`.trim() ||
      owner.email;

    for (const currency of USER_WALLET_CURRENCIES) {
      if (wallets.filter((wallet) => wallet.currency === currency).length === 0) {
        const created = await createSavingWalletWithUniqueNumber(accountRepo, {
          user_id: owner.id,
          account_name: accountName,
          currency,
        });
        wallets.push(created);
        process.stdout.write(
          `Provisioned missing ${currency} savings wallet (${created.account_number}) for ${owner.email}.\n`,
        );
      }
    }

    const invalidCounts = WALLET_CURRENCIES.map((currency) => ({
      currency,
      count: wallets.filter((wallet) => wallet.currency === currency).length,
    })).filter((item) => item.count !== 1);

    if (invalidCounts.length > 0) {
      throw new Error(
        `The settlement user must have exactly one savings wallet per checkout currency. Problem currencies: ${invalidCounts
          .map((d) => `${d.currency} (${d.count})`)
          .join(", ")}.`,
      );
    }
    const key = randomBytes(32).toString("base64url");
    const secret = randomBytes(32).toString("base64url");
    await dataSource.getRepository(Merchant).insert({
      slug,
      name,
      owner_id: owner.id,
      webhook_url: webhookUrl.href,
      return_origins: [...new Set(returnOrigins)],
      api_key_hash: createHash("sha256").update(key).digest("hex"),
      webhook_secret: secret,
    });
    process.stdout.write(
      `Save these once in the merchant backend's secret store:\nPEDXO_PAY_MERCHANT_KEY=${key}\nPEDXO_PAY_WEBHOOK_SECRET=${secret}\n`,
    );
  } finally {
    await dataSource.destroy();
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error && !("code" in error) ? error.message : "Merchant registration failed; verify the database, migrations and merchant slug."}\n`,
  );
  process.exitCode = 1;
});
