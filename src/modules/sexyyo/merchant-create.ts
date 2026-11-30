import "reflect-metadata";
import { createHash, randomBytes } from "node:crypto";
import { dataSource } from "../../config/typeorm.config";
import { AccountTypes } from "../account/dto/account.dto";
import { Account } from "../account/entities/account.entity";
import { User } from "../account/entities/user.entity";
import { Merchant } from "./checkout.entities";
import { WALLET_CURRENCIES } from "./utils/wallet-currencies";

function httpsUrl(value: string) {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash ||
    url.href.length > 2048
  ) {
    throw new Error(
      "Use HTTPS URLs without embedded credentials or fragments.",
    );
  }
  return url;
}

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
  const webhookUrl = httpsUrl(webhook);
  const returnOrigins = origins.map((origin) => {
    const url = httpsUrl(origin);
    if (url.pathname !== "/" || url.search)
      throw new Error("Supply origins without a path or query.");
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
    const wallets = await dataSource
      .getRepository(Account)
      .findBy({ user_id: owner.id, type: AccountTypes.SAVING });
    if (
      WALLET_CURRENCIES.some(
        (currency) =>
          wallets.filter((wallet) => wallet.currency === currency).length !== 1,
      )
    ) {
      throw new Error(
        "The settlement user must have exactly one savings wallet in each supported currency.",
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
