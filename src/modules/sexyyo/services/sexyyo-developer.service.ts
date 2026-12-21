import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { createHash, randomBytes } from "node:crypto";
import { DataSource } from "typeorm";
import { AccountTypes } from "src/modules/account/dto/account.dto";
import { Account } from "src/modules/account/entities/account.entity";
import { User } from "src/modules/account/entities/user.entity";
import { CheckoutEvent, CheckoutSession, Merchant } from "../checkout.entities";
import { MerchantCheckoutService } from "../merchant-checkout.service";
import { createSavingWalletWithUniqueNumber } from "../utils/account-number";
import { parseAllowedCheckoutUrl } from "../utils/checkout-env";
import {
  USER_WALLET_CURRENCIES,
  WALLET_CURRENCIES,
} from "../utils/wallet-currencies";
import {
  RegisterMerchantDto,
  RotateMerchantKeysDto,
  UpdateMerchantDto,
} from "../dto/sexyyo-developer.dto";

@Injectable()
export class SexyyoDeveloperService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly checkoutService: MerchantCheckoutService,
  ) {}

  private toSlug(input: string): string {
    const cleaned = String(input || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64);
    if (cleaned.length >= 2) return cleaned;
    return `app-${randomBytes(3).toString("hex")}`;
  }

  private normalizeOrigins(origins: string[]): string[] {
    if (!Array.isArray(origins) || origins.length === 0) {
      throw new BadRequestException("At least one return origin is required.");
    }
    const parsed = origins.map((raw) => {
      try {
        return parseAllowedCheckoutUrl(String(raw || "").trim()).origin;
      } catch {
        throw new BadRequestException(
          `Invalid return origin URL: "${raw}". Use a valid origin such as https://mystore.com`,
        );
      }
    });
    return [...new Set(parsed)];
  }

  private validateWebhookUrl(raw?: string): string {
    const trimmed = String(raw || "").trim();
    if (!trimmed) {
      return "";
    }
    try {
      return parseAllowedCheckoutUrl(trimmed).href;
    } catch {
      throw new BadRequestException(
        "Invalid webhook URL. Must be a valid HTTPS URL (or localhost HTTP in development).",
      );
    }
  }

  private maskWebhookSecret(secret: string): string {
    const tail = String(secret || "").slice(-6);
    return tail ? `whsec_••••${tail}` : "whsec_••••";
  }

  private async requireOwnedMerchant(
    userId: number,
    slug: string,
  ): Promise<Merchant> {
    const merchant = await this.dataSource
      .getRepository(Merchant)
      .findOneBy({ slug, owner_id: userId });
    if (!merchant) {
      throw new NotFoundException("Merchant application not found.");
    }
    return merchant;
  }

  private async buildMerchantSummary(merchant: Merchant) {
    const sessionRepo = this.dataSource.getRepository(CheckoutSession);
    const sessions = await sessionRepo.find({
      where: { merchant_slug: merchant.slug },
      select: { id: true, status: true, usd_amount_minor: true },
    });
    const paidSessions = sessions.filter((s) => s.status === "paid");
    const totalPaidUsdMinor = paidSessions.reduce(
      (sum, s) => sum + Number(s.usd_amount_minor || 0),
      0,
    );

    return {
      slug: merchant.slug,
      name: merchant.name,
      webhook_url: merchant.webhook_url,
      return_origins: merchant.return_origins || [],
      api_key_prefix: "sk_live_••••",
      webhook_secret_preview: this.maskWebhookSecret(merchant.webhook_secret),
      stats: {
        total_sessions: sessions.length,
        paid_sessions: paidSessions.length,
        total_paid_usd_minor: totalPaidUsdMinor,
      },
    };
  }

  async listMerchants(userId: number) {
    const merchants = await this.dataSource.getRepository(Merchant).find({
      where: { owner_id: userId },
      order: { name: "ASC" },
    });
    return Promise.all(merchants.map((m) => this.buildMerchantSummary(m)));
  }

  async registerMerchant(userId: number, dto: RegisterMerchantDto) {
    const user = await this.dataSource
      .getRepository(User)
      .findOne({ where: { id: userId } });
    if (!user || !user.email_verified) {
      throw new BadRequestException(
        "Verify your email before registering a merchant app.",
      );
    }

    const webhookUrl = this.validateWebhookUrl(dto.webhook_url);
    const returnOrigins = this.normalizeOrigins(dto.return_origins);
    const cleanName = dto.name.trim();
    if (cleanName.length < 2) {
      throw new BadRequestException("Business name must be at least 2 characters.");
    }

    const accountRepo = this.dataSource.getRepository(Account);
    const wallets = await accountRepo.find({
      where: { user_id: user.id, type: AccountTypes.SAVING },
    });
    const accountName =
      `${user.first_name || "User"} ${user.last_name || ""}`.trim() ||
      user.email;

    for (const currency of USER_WALLET_CURRENCIES) {
      if (wallets.filter((w) => w.currency === currency).length === 0) {
        const created = await createSavingWalletWithUniqueNumber(accountRepo, {
          user_id: user.id,
          account_name: accountName,
          currency,
        });
        wallets.push(created);
      }
    }

    const duplicateCurrencies = WALLET_CURRENCIES.filter(
      (currency) => wallets.filter((w) => w.currency === currency).length !== 1,
    );
    if (duplicateCurrencies.length > 0) {
      throw new ConflictException(
        `Your settlement account has duplicate savings wallets for: ${duplicateCurrencies.join(", ")}.`,
      );
    }

    const merchantRepo = this.dataSource.getRepository(Merchant);
    let slug = dto.slug ? dto.slug.trim().toLowerCase() : this.toSlug(cleanName);
    const existing = await merchantRepo.findOneBy({ slug });
    if (existing) {
      if (dto.slug) {
        throw new ConflictException("Merchant slug is already taken.");
      }
      slug = `${slug.slice(0, 58)}-${randomBytes(2).toString("hex")}`;
    }

    const apiKey = randomBytes(32).toString("base64url");
    const webhookSecret = randomBytes(32).toString("base64url");
    const apiKeyHash = createHash("sha256").update(apiKey).digest("hex");

    const merchant = merchantRepo.create({
      slug,
      name: cleanName,
      owner_id: user.id,
      webhook_url: webhookUrl,
      return_origins: returnOrigins,
      api_key_hash: apiKeyHash,
      webhook_secret: webhookSecret,
    });
    await merchantRepo.insert(merchant);

    return {
      merchant: await this.buildMerchantSummary(merchant),
      credentials: {
        api_key: apiKey,
        webhook_secret: webhookSecret,
      },
    };
  }

  async updateMerchant(userId: number, slug: string, dto: UpdateMerchantDto) {
    const merchant = await this.requireOwnedMerchant(userId, slug);
    if (dto.name !== undefined) {
      const cleanName = dto.name.trim();
      if (cleanName.length < 2) {
        throw new BadRequestException("Business name must be at least 2 characters.");
      }
      merchant.name = cleanName;
    }
    if (dto.webhook_url !== undefined) {
      merchant.webhook_url = this.validateWebhookUrl(dto.webhook_url);
    }
    if (dto.return_origins !== undefined) {
      merchant.return_origins = this.normalizeOrigins(dto.return_origins);
    }
    await this.dataSource.getRepository(Merchant).save(merchant);
    return this.buildMerchantSummary(merchant);
  }

  async rotateKeys(userId: number, slug: string, dto: RotateMerchantKeysDto) {
    const merchant = await this.requireOwnedMerchant(userId, slug);
    const rotateApi = dto?.rotate_api_key !== false;
    const rotateWebhook = dto?.rotate_webhook_secret !== false;

    const credentials: { slug: string; api_key?: string; webhook_secret?: string } = {
      slug: merchant.slug,
    };

    if (rotateApi) {
      const apiKey = randomBytes(32).toString("base64url");
      merchant.api_key_hash = createHash("sha256").update(apiKey).digest("hex");
      credentials.api_key = apiKey;
    }
    if (rotateWebhook) {
      const webhookSecret = randomBytes(32).toString("base64url");
      merchant.webhook_secret = webhookSecret;
      credentials.webhook_secret = webhookSecret;
    }

    await this.dataSource.getRepository(Merchant).save(merchant);
    return credentials;
  }

  async listSessions(userId: number, slug: string) {
    await this.requireOwnedMerchant(userId, slug);
    const sessions = await this.dataSource
      .getRepository(CheckoutSession)
      .find({
        where: { merchant_slug: slug },
        order: { expires_at: "DESC" },
        take: 50,
      });

    return sessions.map(({ payer_id, ...rest }) => ({
      ...rest,
      status:
        rest.status === "pending" && rest.expires_at.getTime() <= Date.now()
          ? "expired"
          : rest.status,
    }));
  }

  async refundSession(userId: number, slug: string, sessionId: string) {
    const merchant = await this.requireOwnedMerchant(userId, slug);
    return this.checkoutService.refund(merchant, sessionId);
  }

  async listWebhooks(userId: number, slug: string) {
    await this.requireOwnedMerchant(userId, slug);
    const events = await this.dataSource
      .getRepository(CheckoutEvent)
      .find({
        where: { merchant_slug: slug },
        take: 50,
      });

    return events.map((evt) => ({
      id: evt.id,
      type: String((evt.payload as any)?.type || "unknown"),
      session_id: String((evt.payload as any)?.data?.id || ""),
      attempts: evt.attempts,
      delivered: evt.next_attempt_at === null,
      next_attempt_at: evt.next_attempt_at,
    }));
  }
}
