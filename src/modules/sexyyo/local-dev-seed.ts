import "reflect-metadata";
import * as bcrypt from "bcrypt";
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import type { DataSource, EntityManager } from "typeorm";
import { AccountTypes, Currency } from "../account/dto/account.dto";
import { Account } from "../account/entities/account.entity";
import { User } from "../account/entities/user.entity";
import { Transactions } from "../transactions/entities/transaction.entity";
import {
  TransactionStatus,
  TransactionTypes,
} from "../transactions/transactionEnum/transaction.enum";
import { Merchant } from "./checkout.entities";
import {
  isLocalCheckoutAllowed,
  isProductionCheckoutEnv,
  parseAllowedCheckoutUrl,
} from "./utils/checkout-env";
import {
  validateStrongPassword,
  validateStrongPin,
} from "./utils/credential-policy";
import { WALLET_CURRENCIES } from "./utils/wallet-currencies";

export const LOCAL_DEV_PAYER_MIN_BALANCES: Readonly<
  Partial<Record<Currency, number>>
> = Object.freeze({
  [Currency.USD]: 1000,
  [Currency.GBP]: 1000,
  [Currency.EUR]: 1000,
  [Currency.NGN]: 2_000_000,
  [Currency.USDT]: 1000,
  [Currency.USDC]: 1000,
});

export interface LocalDevSeedOptions {
  merchantSlug?: string;
  merchantName?: string;
  webhookUrl?: string;
  returnOrigins?: string[];
  merchantKey?: string;
  webhookSecret?: string;
  rotateKeys?: boolean;
  ownerEmail?: string;
  payerEmail?: string;
  payerPassword?: string;
  payerPin?: string;
}

export interface LocalDevSeedResult {
  merchantSlug: string;
  merchantName: string;
  webhookUrl: string;
  returnOrigins: string[];
  ownerEmail: string;
  ownerId: number;
  payerEmail: string;
  payerId: number;
  merchantKeyRotated: boolean;
  webhookSecretRotated: boolean;
  merchantKey?: string;
  webhookSecret?: string;
  payerPassword?: string;
  payerPin?: string;
  payerTopUps: Array<{ currency: Currency; added: number; closingBalance: number }>;
}

function assertLocalSeedAllowed(): void {
  if (isProductionCheckoutEnv() || !isLocalCheckoutAllowed()) {
    throw new Error(
      "Local checkout fixture seeding is disabled in production or when local checkout URLs are disallowed.",
    );
  }
}

function generateStrongRandomPassword(
  email: string,
  firstName: string,
  lastName: string,
): string {
  for (let attempt = 0; attempt < 25; attempt++) {
    const candidate = `Loc!${randomBytes(9).toString("base64url")}9aA`;
    if (
      validateStrongPassword(candidate, { email, firstName, lastName }) === null
    ) {
      return candidate;
    }
  }
  throw new Error("Failed to generate a compliant local payer password.");
}

function generateStrongRandomPin(): string {
  for (let attempt = 0; attempt < 50; attempt++) {
    const candidate = String(randomInt(100000, 1000000));
    if (validateStrongPin(candidate) === null) {
      return candidate;
    }
  }
  throw new Error("Failed to generate a compliant local payer PIN.");
}

async function createNextAccountNumberAllocator(manager: EntityManager) {
  const [latestSaving] = await manager.find(Account, {
    select: { account_number: true },
    where: { type: AccountTypes.SAVING },
    order: { id: "DESC" },
    take: 1,
  });
  const baseStart = 1_000_000_000;
  const parsed = latestSaving?.account_number
    ? parseInt(latestSaving.account_number, 10)
    : baseStart;
  let cursor = Number.isFinite(parsed) && parsed >= baseStart ? parsed : baseStart;
  return () => {
    cursor += 1;
    return String(cursor);
  };
}

async function ensureUserWallets(
  manager: EntityManager,
  user: User,
  nextAccountNumber: () => string,
): Promise<Account[]> {
  const existing = await manager.find(Account, {
    where: { user_id: user.id, type: AccountTypes.SAVING },
  });
  const byCurrency = new Map<string, Account>();
  for (const wallet of existing) {
    if (wallet.is_restricted || wallet.restriction_reason) {
      wallet.is_restricted = false;
      wallet.restriction_reason = null;
      await manager.save(Account, wallet);
    }
    byCurrency.set(wallet.currency, wallet);
  }
  const accountName =
    `${user.first_name || "Local"} ${user.last_name || ""}`.trim() ||
    user.email;
  for (const currency of WALLET_CURRENCIES) {
    if (!byCurrency.has(currency)) {
      const created = manager.create(Account, {
        user_id: user.id,
        account_name: accountName,
        account_number: nextAccountNumber(),
        currency,
        type: AccountTypes.SAVING,
        balance: 0,
        is_restricted: false,
        restriction_reason: null,
      });
      const saved = await manager.save(Account, created);
      byCurrency.set(currency, saved);
    }
  }
  return WALLET_CURRENCIES.map((currency) => byCurrency.get(currency)!);
}

export async function seedLocalCheckoutFixtures(
  targetDataSource: DataSource,
  options: LocalDevSeedOptions = {},
): Promise<LocalDevSeedResult> {
  assertLocalSeedAllowed();

  const merchantSlug = (
    options.merchantSlug ??
    process.env.LOCAL_MERCHANT_SLUG?.trim() ??
    "hangaut"
  ).trim();
  if (!/^[a-z0-9-]{1,64}$/.test(merchantSlug)) {
    throw new Error("Invalid merchant slug.");
  }

  const merchantName = (
    options.merchantName ??
    process.env.LOCAL_MERCHANT_NAME?.trim() ??
    "Hangaut Local"
  ).trim();
  if (!merchantName || merchantName.length > 100) {
    throw new Error("Invalid merchant name.");
  }

  const rawWebhook = (
    options.webhookUrl ??
    process.env.LOCAL_WEBHOOK_URL?.trim() ??
    "http://localhost:3400/bookings/pedxo/webhook"
  ).trim();
  const webhookUrl = parseAllowedCheckoutUrl(rawWebhook).href;

  const rawOrigins =
    options.returnOrigins ??
    (process.env.LOCAL_RETURN_ORIGIN?.split(",")
      .map((entry) => entry.trim())
      .filter(Boolean) || ["http://localhost:5173"]);
  if (!rawOrigins.length) {
    throw new Error("At least one return origin is required.");
  }
  const returnOrigins = [
    ...new Set(
      rawOrigins.map(
        (origin) =>
          parseAllowedCheckoutUrl(origin, { requireOriginOnly: true }).origin,
      ),
    ),
  ];

  const explicitMerchantKey = (
    options.merchantKey ?? process.env.LOCAL_MERCHANT_KEY?.trim()
  )?.trim();
  if (
    explicitMerchantKey &&
    !/^[A-Za-z0-9_-]{43}$/.test(explicitMerchantKey)
  ) {
    throw new Error(
      "LOCAL_MERCHANT_KEY must be a 43-character base64url string.",
    );
  }
  const explicitWebhookSecret = (
    options.webhookSecret ?? process.env.LOCAL_WEBHOOK_SECRET?.trim()
  )?.trim();

  const ownerEmail = (
    options.ownerEmail ??
    process.env.LOCAL_MERCHANT_OWNER_EMAIL?.trim() ??
    "merchant-hangaut@local.pedxo.test"
  )
    .trim()
    .toLowerCase();
  const payerEmail = (
    options.payerEmail ??
    process.env.LOCAL_PAYER_EMAIL?.trim() ??
    "payer@local.pedxo.test"
  )
    .trim()
    .toLowerCase();

  const explicitPayerPassword = (
    options.payerPassword ?? process.env.LOCAL_PAYER_PASSWORD?.trim()
  )?.trim();
  if (explicitPayerPassword) {
    const pwError = validateStrongPassword(explicitPayerPassword, {
      email: payerEmail,
      firstName: "Local",
      lastName: "Payer",
    });
    if (pwError) throw new Error(pwError);
  }

  const explicitPayerPin = (
    options.payerPin ?? process.env.LOCAL_PAYER_PIN?.trim()
  )?.trim();
  if (explicitPayerPin) {
    const pinError = validateStrongPin(explicitPayerPin);
    if (pinError) throw new Error(pinError);
  }

  return targetDataSource.transaction(async (manager) => {
    const nextAccountNumber = await createNextAccountNumberAllocator(manager);

    // 1. Ensure verified settlement owner + 5 SAVING wallets
    let owner = await manager.findOneBy(User, { email: ownerEmail });
    if (!owner) {
      owner = await manager.save(
        User,
        manager.create(User, {
          email: ownerEmail,
          first_name: "Hangaut",
          last_name: "Merchant",
          email_verified: true,
          is_restricted: false,
          restriction_reason: null,
          password: null,
          transaction_pin: null,
        }),
      );
    } else if (
      !owner.email_verified ||
      owner.is_restricted ||
      owner.restriction_reason
    ) {
      owner.email_verified = true;
      owner.is_restricted = false;
      owner.restriction_reason = null;
      owner = await manager.save(User, owner);
    }
    await ensureUserWallets(manager, owner, nextAccountNumber);

    // 2. Idempotently upsert Merchant
    const existingMerchant = await manager.findOneBy(Merchant, {
      slug: merchantSlug,
    });
    let outputMerchantKey: string | undefined;
    let outputWebhookSecret: string | undefined;
    let merchantKeyRotated = false;
    let webhookSecretRotated = false;

    if (!existingMerchant) {
      const key = explicitMerchantKey || randomBytes(32).toString("base64url");
      const secret =
        explicitWebhookSecret || randomBytes(32).toString("base64url");
      await manager.insert(Merchant, {
        slug: merchantSlug,
        name: merchantName,
        owner_id: owner.id,
        webhook_url: webhookUrl,
        return_origins: returnOrigins,
        api_key_hash: createHash("sha256").update(key).digest("hex"),
        webhook_secret: secret,
      });
      outputMerchantKey = key;
      outputWebhookSecret = secret;
      merchantKeyRotated = true;
      webhookSecretRotated = true;
    } else {
      existingMerchant.owner_id = owner.id;
      existingMerchant.name = merchantName;
      existingMerchant.webhook_url = webhookUrl;
      existingMerchant.return_origins = returnOrigins;
      if (explicitMerchantKey || options.rotateKeys) {
        const key =
          explicitMerchantKey || randomBytes(32).toString("base64url");
        existingMerchant.api_key_hash = createHash("sha256")
          .update(key)
          .digest("hex");
        outputMerchantKey = key;
        merchantKeyRotated = true;
      }
      if (explicitWebhookSecret || options.rotateKeys) {
        const secret =
          explicitWebhookSecret || randomBytes(32).toString("base64url");
        existingMerchant.webhook_secret = secret;
        outputWebhookSecret = secret;
        webhookSecretRotated = true;
      }
      await manager.save(Merchant, existingMerchant);
    }

    // 3. Ensure verified payer + PIN + funded 5 SAVING wallets
    let payer = await manager.findOneBy(User, { email: payerEmail });
    let outputPayerPassword: string | undefined;
    let outputPayerPin: string | undefined;

    if (!payer) {
      const rawPassword =
        explicitPayerPassword ||
        generateStrongRandomPassword(payerEmail, "Local", "Payer");
      const rawPin = explicitPayerPin || generateStrongRandomPin();
      payer = await manager.save(
        User,
        manager.create(User, {
          email: payerEmail,
          first_name: "Local",
          last_name: "Payer",
          email_verified: true,
          is_restricted: false,
          restriction_reason: null,
          password: await bcrypt.hash(rawPassword, 10),
          transaction_pin: await bcrypt.hash(rawPin, 10),
        }),
      );
      outputPayerPassword = rawPassword;
      outputPayerPin = rawPin;
    } else {
      let dirty = false;
      if (!payer.email_verified || payer.is_restricted || payer.restriction_reason) {
        payer.email_verified = true;
        payer.is_restricted = false;
        payer.restriction_reason = null;
        dirty = true;
      }
      if (explicitPayerPassword) {
        payer.password = await bcrypt.hash(explicitPayerPassword, 10);
        outputPayerPassword = explicitPayerPassword;
        dirty = true;
      }
      if (explicitPayerPin) {
        payer.transaction_pin = await bcrypt.hash(explicitPayerPin, 10);
        outputPayerPin = explicitPayerPin;
        dirty = true;
      } else if (!payer.transaction_pin) {
        const rawPin = generateStrongRandomPin();
        payer.transaction_pin = await bcrypt.hash(rawPin, 10);
        outputPayerPin = rawPin;
        dirty = true;
      }
      if (dirty) {
        payer = await manager.save(User, payer);
      }
    }

    const payerWallets = await ensureUserWallets(
      manager,
      payer,
      nextAccountNumber,
    );
    const payerTopUps: LocalDevSeedResult["payerTopUps"] = [];

    for (const wallet of payerWallets) {
      const currency = wallet.currency as Currency;
      const targetMin = LOCAL_DEV_PAYER_MIN_BALANCES[currency] ?? 0;
      const opening = Math.round(Number(wallet.balance || 0) * 100) / 100;
      if (opening < targetMin) {
        const added = Math.round((targetMin - opening) * 100) / 100;
        const closing = Math.round((opening + added) * 100) / 100;
        wallet.balance = closing;
        await manager.save(Account, wallet);
        await manager.save(
          Transactions,
          manager.create(Transactions, {
            account_number: wallet.account_number,
            type: TransactionTypes.DEPOSIT,
            status: TransactionStatus.SUCCESSFUL,
            currency,
            opening_balance: opening,
            amount: added,
            closing_balance: closing,
            payment_ref: `SEED-${randomUUID()}`,
            initiator_name: "Local Dev Seed",
            initiator_accountNumber: "0000000000",
            recipient_name: wallet.account_name,
            recipient_accountNumber: wallet.account_number,
            narration: "Local dev checkout seed top-up",
            description: `Seeded local ${currency} wallet balance`,
            ini_reference: "LOCAL_DEV_SEED",
          }),
        );
        payerTopUps.push({ currency, added, closingBalance: closing });
      }
    }

    return {
      merchantSlug,
      merchantName,
      webhookUrl,
      returnOrigins,
      ownerEmail,
      ownerId: owner.id,
      payerEmail,
      payerId: payer.id,
      merchantKeyRotated,
      webhookSecretRotated,
      ...(outputMerchantKey ? { merchantKey: outputMerchantKey } : {}),
      ...(outputWebhookSecret ? { webhookSecret: outputWebhookSecret } : {}),
      ...(outputPayerPassword ? { payerPassword: outputPayerPassword } : {}),
      ...(outputPayerPin ? { payerPin: outputPayerPin } : {}),
      payerTopUps,
    };
  });
}

async function main() {
  const { dataSource } = await import("../../config/typeorm.config");
  assertLocalSeedAllowed();

  const rotateKeys = process.argv.includes("--rotate");
  await dataSource
    .setOptions({ synchronize: false, migrationsRun: false, logging: false })
    .initialize();
  try {
    const result = await seedLocalCheckoutFixtures(dataSource, { rotateKeys });
    const lines = [
      `Seeded local checkout fixtures for merchant "${result.merchantSlug}" (owner #${result.ownerId}, payer #${result.payerId}).`,
      `LOCAL_MERCHANT_SLUG=${result.merchantSlug}`,
      `LOCAL_WEBHOOK_URL=${result.webhookUrl}`,
      `LOCAL_RETURN_ORIGIN=${result.returnOrigins.join(",")}`,
      `LOCAL_PAYER_EMAIL=${result.payerEmail}`,
    ];
    if (result.merchantKey) {
      lines.push(`PEDXO_MERCHANT_SECRET_KEY=${result.merchantKey}`);
    } else {
      lines.push(
        "PEDXO_MERCHANT_SECRET_KEY=(existing key preserved; pass --rotate or LOCAL_MERCHANT_KEY to update)",
      );
    }
    if (result.webhookSecret) {
      lines.push(`PEDXO_WEBHOOK_SECRET=${result.webhookSecret}`);
    } else {
      lines.push(
        "PEDXO_WEBHOOK_SECRET=(existing secret preserved; pass --rotate or LOCAL_WEBHOOK_SECRET to update)",
      );
    }
    if (result.payerPassword) {
      lines.push(`LOCAL_PAYER_PASSWORD=${result.payerPassword}`);
    }
    if (result.payerPin) {
      lines.push(`LOCAL_PAYER_PIN=${result.payerPin}`);
    }
    if (result.payerTopUps.length) {
      lines.push(
        `Topped up payer wallets: ${result.payerTopUps
          .map((t) => `${t.currency} +${t.added} => ${t.closingBalance}`)
          .join(", ")}`,
      );
    }
    process.stdout.write(`${lines.join("\n")}\n`);
  } finally {
    await dataSource.destroy();
  }
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : "Local checkout seed failed."}\n`,
    );
    process.exitCode = 1;
  });
}
