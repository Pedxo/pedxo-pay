import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from "@nestjs/common";
import { createHash } from "node:crypto";
import { Currency } from "src/modules/account/dto/account.dto";
import { Account } from "src/modules/account/entities/account.entity";
import { User } from "src/modules/account/entities/user.entity";
import { CheckoutSession, Merchant } from "../checkout.entities";
import { SexyyoDeveloperService } from "./sexyyo-developer.service";

describe("SexyyoDeveloperService", () => {
  it("registers a merchant app self-serve, hashes a 43-char API key, and auto-provisions missing wallets", async () => {
    const user = {
      id: 7,
      first_name: "Ada",
      last_name: "Okafor",
      email: "ada@pedxo.com",
      email_verified: true,
    };

    const wallets = [
      { id: 1, user_id: 7, currency: Currency.NGN, type: "saving", account_number: "2000000001" },
      { id: 2, user_id: 7, currency: Currency.USD, type: "saving", account_number: "2000000002" },
      { id: 3, user_id: 7, currency: Currency.GBP, type: "saving", account_number: "2000000003" },
      { id: 4, user_id: 7, currency: Currency.USDT, type: "saving", account_number: "2000000004" },
      { id: 5, user_id: 7, currency: Currency.USDC, type: "saving", account_number: "2000000005" },
    ];

    const insertedMerchants: any[] = [];
    const userRepo = { findOne: jest.fn().mockResolvedValue(user) };
    const accountRepo = {
      find: jest.fn().mockResolvedValue([...wallets]),
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((d) => ({ id: 99, ...d })),
      save: jest.fn(async (a) => a),
    };
    const merchantRepo = {
      findOneBy: jest.fn().mockResolvedValue(null),
      create: jest.fn((d) => d),
      insert: jest.fn(async (m) => {
        insertedMerchants.push(m);
        return m;
      }),
    };
    const sessionRepo = { find: jest.fn().mockResolvedValue([]) };

    const dataSource = {
      getRepository: jest.fn((entity) => {
        if (entity === User) return userRepo;
        if (entity === Account) return accountRepo;
        if (entity === Merchant) return merchantRepo;
        if (entity === CheckoutSession) return sessionRepo;
        return null;
      }),
    };

    const service = new SexyyoDeveloperService(dataSource as any, {} as any);
    const res = await service.registerMerchant(7, {
      name: "Acme Store",
      webhook_url: "https://api.acmestore.com/webhooks/pedxo",
      return_origins: ["https://acmestore.com/checkout/return"],
    });

    // EUR wallet was auto-provisioned
    expect(accountRepo.save).toHaveBeenCalledTimes(1);
    expect(res.merchant.slug).toBe("acme-store");
    expect(res.merchant.return_origins).toEqual(["https://acmestore.com"]);
    expect(res.credentials.api_key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(res.credentials.webhook_secret).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const expectedHash = createHash("sha256")
      .update(res.credentials.api_key)
      .digest("hex");
    expect(insertedMerchants[0].api_key_hash).toBe(expectedHash);
  });

  it("rejects unverified users and duplicate explicit slugs", async () => {
    const userRepo = {
      findOne: jest.fn().mockResolvedValueOnce({ id: 1, email_verified: false }),
    };
    const dataSource = {
      getRepository: jest.fn((entity) => {
        if (entity === User) return userRepo;
        return null;
      }),
    };
    const service = new SexyyoDeveloperService(dataSource as any, {} as any);

    await expect(
      service.registerMerchant(1, {
        name: "Unverified Co",
        webhook_url: "https://api.unverified.com/wh",
        return_origins: ["https://unverified.com"],
      }),
    ).rejects.toThrow(BadRequestException);

    // Duplicate explicit slug
    const verifiedUser = { id: 2, email: "v@pedxo.com", email_verified: true };
    const accountRepo = {
      find: jest.fn().mockResolvedValue([
        { currency: Currency.NGN },
        { currency: Currency.USD },
        { currency: Currency.GBP },
        { currency: Currency.EUR },
        { currency: Currency.USDT },
        { currency: Currency.USDC },
      ]),
    };
    const merchantRepo = {
      findOneBy: jest.fn().mockResolvedValue({ slug: "taken-slug" }),
    };
    const ds2 = {
      getRepository: jest.fn((entity) => {
        if (entity === User) return { findOne: jest.fn().mockResolvedValue(verifiedUser) };
        if (entity === Account) return accountRepo;
        if (entity === Merchant) return merchantRepo;
        return null;
      }),
    };
    const service2 = new SexyyoDeveloperService(ds2 as any, {} as any);

    await expect(
      service2.registerMerchant(2, {
        name: "Taken Co",
        slug: "taken-slug",
        webhook_url: "https://api.taken.com/wh",
        return_origins: ["https://taken.com"],
      }),
    ).rejects.toThrow(ConflictException);
  });

  it("enforces ownership on updates and rotates keys", async () => {
    const owned = {
      slug: "my-app",
      name: "My App",
      owner_id: 5,
      webhook_url: "https://api.myapp.com/wh",
      return_origins: ["https://myapp.com"],
      api_key_hash: "old_hash",
      webhook_secret: "old_secret_123456",
    };

    const merchantRepo = {
      findOneBy: jest.fn().mockImplementation(async ({ slug, owner_id }) => {
        if (slug === "my-app" && owner_id === 5) return owned;
        return null;
      }),
      save: jest.fn(async (m) => m),
    };
    const sessionRepo = { find: jest.fn().mockResolvedValue([]) };

    const dataSource = {
      getRepository: jest.fn((entity) => {
        if (entity === Merchant) return merchantRepo;
        if (entity === CheckoutSession) return sessionRepo;
        return null;
      }),
    };

    const service = new SexyyoDeveloperService(dataSource as any, {} as any);

    await expect(
      service.updateMerchant(99, "my-app", { name: "Hijack" }),
    ).rejects.toThrow(NotFoundException);

    const updated = await service.updateMerchant(5, "my-app", {
      name: "My App v2",
      return_origins: ["https://app.myapp.com/return"],
    });
    expect(updated.name).toBe("My App v2");
    expect(updated.return_origins).toEqual(["https://app.myapp.com"]);

    const rotated = await service.rotateKeys(5, "my-app", {
      rotate_api_key: true,
      rotate_webhook_secret: true,
    });
    expect(rotated.api_key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(rotated.webhook_secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(owned.api_key_hash).not.toBe("old_hash");
  });

  it("registers a merchant without a webhook_url and stores empty string", async () => {
    const user = {
      id: 5,
      first_name: "Ada",
      last_name: "Okafor",
      email: "ada@pedxo.com",
      email_verified: true,
    };
    const wallets = [
      { id: 1, user_id: 5, currency: Currency.NGN, type: "saving", account_number: "2000000001" },
      { id: 2, user_id: 5, currency: Currency.USD, type: "saving", account_number: "2000000002" },
      { id: 3, user_id: 5, currency: Currency.EUR, type: "saving", account_number: "2000000003" },
      { id: 4, user_id: 5, currency: Currency.GBP, type: "saving", account_number: "2000000004" },
      { id: 5, user_id: 5, currency: Currency.USDT, type: "saving", account_number: "2000000005" },
      { id: 6, user_id: 5, currency: Currency.USDC, type: "saving", account_number: "2000000006" },
    ];
    const insertedMerchants: any[] = [];
    const userRepo = { findOne: jest.fn().mockResolvedValue(user) };
    const accountRepo = {
      find: jest.fn().mockResolvedValue(wallets),
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((d) => ({ id: 99, ...d })),
      save: jest.fn(async (a) => a),
    };
    const merchantRepo = {
      findOneBy: jest.fn().mockResolvedValue(null),
      create: jest.fn((d) => d),
      insert: jest.fn(async (m) => {
        insertedMerchants.push(m);
        return m;
      }),
    };
    const sessionRepo = { find: jest.fn().mockResolvedValue([]) };
    const dataSource = {
      getRepository: jest.fn((entity) => {
        if (entity === User) return userRepo;
        if (entity === Account) return accountRepo;
        if (entity === Merchant) return merchantRepo;
        if (entity === CheckoutSession) return sessionRepo;
        return null;
      }),
    };
    const service = new SexyyoDeveloperService(dataSource as any, {} as any);

    const created = await service.registerMerchant(5, {
      name: "No Webhook Shop",
      return_origins: ["https://nowebhook.com"],
    });

    expect(created.merchant.webhook_url).toBe("");
    expect(insertedMerchants[0].webhook_url).toBe("");
  });
});
