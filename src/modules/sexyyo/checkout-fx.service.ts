import { Injectable, ServiceUnavailableException } from "@nestjs/common";
import { Currency } from "../account/dto/account.dto";
import { CheckoutQuote } from "./checkout.entities";
import { WALLET_CURRENCIES } from "./utils/wallet-currencies";

export function calculateQuotes(
  usdMinor: number,
  rates: Record<string, number>,
): CheckoutQuote[] {
  return WALLET_CURRENCIES.map((currency) => {
    const rate =
      currency === Currency.GBP || currency === Currency.NGN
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
  private cached?: { rates: Record<string, number>; expires: number };
  private pending?: Promise<Record<string, number>>;

  async quote(usdMinor: number) {
    if (this.cached && this.cached.expires > Date.now()) {
      return calculateQuotes(usdMinor, this.cached.rates);
    }
    this.pending ??= this.load().finally(() => {
      this.pending = undefined;
    });
    return calculateQuotes(usdMinor, await this.pending);
  }

  private async load(): Promise<Record<string, number>> {
    try {
      const url = process.env.PEDXO_USD_RATES_URL;
      if (!url || new URL(url).protocol !== "https:") throw new Error();
      const response = await fetch(url, {
        signal: AbortSignal.timeout(5000),
        redirect: "error",
      });
      if (!response.ok) throw new Error();
      const body = await response.json();
      if (body.base !== "USD") throw new Error();
      calculateQuotes(100, body.rates);
      this.cached = { rates: body.rates, expires: Date.now() + 300_000 };
      return body.rates;
    } catch {
      throw new ServiceUnavailableException(
        "Exchange rates are temporarily unavailable.",
      );
    }
  }
}
