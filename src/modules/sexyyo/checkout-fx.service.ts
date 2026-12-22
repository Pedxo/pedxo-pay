import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import { Currency } from "../account/dto/account.dto";
import { CheckoutQuote } from "./checkout.entities";
import {
  LOCAL_DEV_USD_RATES,
  isLocalCheckoutAllowed,
  isProductionCheckoutEnv,
  parseAllowedCheckoutUrl,
} from "./utils/checkout-env";
import { WALLET_CURRENCIES } from "./utils/wallet-currencies";

export function calculateQuotes(
  usdMinor: number,
  rates: Record<string, number>,
): CheckoutQuote[] {
  return WALLET_CURRENCIES.map((currency) => {
    const rate =
      currency === Currency.GBP ||
      currency === Currency.EUR ||
      currency === Currency.NGN
        ? rates[currency]
        : 1;
    const amount = Math.round(usdMinor * rate);
    if (
      !Number.isFinite(rate) ||
      rate <= 0 ||
      !Number.isSafeInteger(amount) ||
      amount < 1 ||
      amount > 0xffffffff
    ) {
      throw new ServiceUnavailableException(
        "A valid exchange quote could not be calculated.",
      );
    }
    return { currency, rate, amount_minor: amount };
  });
}

@Injectable()
export class CheckoutFxService {
  private readonly logger = new Logger(CheckoutFxService.name);
  private cached?: {
    rates: Record<string, number>;
    expires: number;
    key: string;
  };
  private pending?: Promise<Record<string, number>>;
  private pendingKey?: string;

  async quote(usdMinor: number) {
    const rawUrl = process.env.PEDXO_USD_RATES_URL?.trim() || "";
    const cacheKey = `${rawUrl}|${isProductionCheckoutEnv()}|${isLocalCheckoutAllowed()}`;
    if (
      this.cached &&
      this.cached.expires > Date.now() &&
      this.cached.key === cacheKey
    ) {
      return calculateQuotes(usdMinor, this.cached.rates);
    }
    if (!this.pending || this.pendingKey !== cacheKey) {
      this.pendingKey = cacheKey;
      this.pending = this.load(rawUrl, cacheKey).finally(() => {
        if (this.pendingKey === cacheKey) {
          this.pending = undefined;
          this.pendingKey = undefined;
        }
      });
    }
    return calculateQuotes(usdMinor, await this.pending);
  }

  private async fetchStablecoinUsdRates(): Promise<{
    USDT: number;
    USDC: number;
  }> {
    const rawCryptoUrl =
      process.env.PEDXO_CRYPTO_RATES_URL?.trim() ||
      "https://api.coingecko.com/api/v3/simple/price?ids=tether,usd-coin&vs_currencies=usd";
    try {
      const parsed = parseAllowedCheckoutUrl(rawCryptoUrl);
      const response = await fetch(parsed.href, {
        signal: AbortSignal.timeout(4000),
        redirect: "error",
      });
      if (!response.ok) return { USDT: 1, USDC: 1 };
      const body: any = await response.json();
      const tetherUsd = Number(body?.tether?.usd);
      const usdcUsd = Number(body?.["usd-coin"]?.usd);
      return {
        USDT:
          Number.isFinite(tetherUsd) && tetherUsd > 0
            ? Number((1 / tetherUsd).toFixed(6))
            : 1,
        USDC:
          Number.isFinite(usdcUsd) && usdcUsd > 0
            ? Number((1 / usdcUsd).toFixed(6))
            : 1,
      };
    } catch {
      return { USDT: 1, USDC: 1 };
    }
  }

  async getLiveUsdRates(): Promise<{
    rates: Record<"USD" | "NGN" | "GBP" | "EUR" | "USDT" | "USDC", number>;
    updated_at: string;
  }> {
    const rawUrl =
      process.env.PEDXO_USD_RATES_URL?.trim() ||
      "https://open.er-api.com/v6/latest/USD";
    const cacheKey = `live|${rawUrl}`;
    if (
      this.cached &&
      this.cached.expires > Date.now() &&
      this.cached.key === cacheKey
    ) {
      return {
        rates: {
          USD: 1,
          NGN: this.cached.rates.NGN,
          GBP: this.cached.rates.GBP,
          EUR: this.cached.rates.EUR,
          USDT: this.cached.rates.USDT ?? 1,
          USDC: this.cached.rates.USDC ?? 1,
        },
        updated_at: new Date(this.cached.expires - 300_000).toISOString(),
      };
    }

    try {
      const parsed = parseAllowedCheckoutUrl(rawUrl);
      const [response, stable] = await Promise.all([
        fetch(parsed.href, {
          signal: AbortSignal.timeout(5000),
          redirect: "error",
        }),
        this.fetchStablecoinUsdRates(),
      ]);
      if (!response.ok) throw new Error("Rate fetch failed");
      const body: any = await response.json();
      const base = body?.base || body?.base_code;
      if (base !== "USD" || !body?.rates) throw new Error("Invalid rate payload");
      const ngn = Number(body.rates.NGN);
      const gbp = Number(body.rates.GBP);
      const eur = Number(body.rates.EUR);
      if (
        !Number.isFinite(ngn) ||
        ngn <= 0 ||
        !Number.isFinite(gbp) ||
        gbp <= 0 ||
        !Number.isFinite(eur) ||
        eur <= 0
      ) {
        throw new Error("Invalid currency rate values");
      }
      const normalized = {
        USD: 1,
        NGN: ngn,
        GBP: gbp,
        EUR: eur,
        USDT: stable.USDT,
        USDC: stable.USDC,
      };
      this.cached = {
        rates: normalized,
        expires: Date.now() + 300_000,
        key: cacheKey,
      };
      return {
        rates: normalized,
        updated_at: new Date().toISOString(),
      };
    } catch {
      if (isLocalCheckoutAllowed()) {
        this.logger.warn(
          "Live FX fetch failed; using local development fallback rates.",
        );
        const normalized = {
          USD: 1,
          NGN: LOCAL_DEV_USD_RATES.NGN,
          GBP: LOCAL_DEV_USD_RATES.GBP,
          EUR: LOCAL_DEV_USD_RATES.EUR,
          USDT: 1,
          USDC: 1,
        };
        return {
          rates: normalized,
          updated_at: new Date().toISOString(),
        };
      }
      throw new ServiceUnavailableException(
        "Exchange rates are temporarily unavailable.",
      );
    }
  }

  private async load(
    rawUrl: string,
    cacheKey: string,
  ): Promise<Record<string, number>> {
    if (!rawUrl) {
      if (!isLocalCheckoutAllowed()) {
        throw new ServiceUnavailableException(
          "Exchange rates are temporarily unavailable.",
        );
      }
      this.logger.warn(
        "PEDXO_USD_RATES_URL is unset; using non-production local development fallback FX rates.",
      );
      const rates = { ...LOCAL_DEV_USD_RATES };
      this.cached = {
        rates,
        expires: Date.now() + 300_000,
        key: cacheKey,
      };
      return rates;
    }

    try {
      const parsed = parseAllowedCheckoutUrl(rawUrl);
      const response = await fetch(parsed.href, {
        signal: AbortSignal.timeout(5000),
        redirect: "error",
      });
      if (!response.ok) throw new Error();
      const body = await response.json();
      if (body.base !== "USD") throw new Error();
      calculateQuotes(100, body.rates);
      this.cached = {
        rates: body.rates,
        expires: Date.now() + 300_000,
        key: cacheKey,
      };
      return body.rates;
    } catch {
      throw new ServiceUnavailableException(
        "Exchange rates are temporarily unavailable.",
      );
    }
  }
}
