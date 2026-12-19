import { ServiceUnavailableException } from "@nestjs/common";
import { Currency } from "../account/dto/account.dto";
import { CheckoutFxService, calculateQuotes } from "./checkout-fx.service";
import {
  DEFAULT_WALLET_CHECKOUT_URL,
  LOCAL_DEV_USD_RATES,
  getWalletCheckoutBaseUrl,
  isLocalCheckoutAllowed,
  isLoopbackHostname,
  isProductionCheckoutEnv,
  parseAllowedCheckoutUrl,
} from "./utils/checkout-env";

describe("checkout-env & CheckoutFxService", () => {
  const originalEnv = { ...process.env };
  const originalFetch = global.fetch;

  afterEach(() => {
    process.env = { ...originalEnv };
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  describe("checkout-env policy helpers", () => {
    test("isProductionCheckoutEnv detects APP_ENV=production or unset APP_ENV with NODE_ENV=production", () => {
      process.env.APP_ENV = "production";
      process.env.NODE_ENV = "development";
      expect(isProductionCheckoutEnv()).toBe(true);

      delete process.env.APP_ENV;
      process.env.NODE_ENV = "production";
      expect(isProductionCheckoutEnv()).toBe(true);

      process.env.APP_ENV = "development";
      process.env.NODE_ENV = "production";
      expect(isProductionCheckoutEnv()).toBe(false);
    });

    test("isLocalCheckoutAllowed fails closed in production even when ALLOW_LOCAL_CHECKOUT_URLS=true", () => {
      process.env.APP_ENV = "production";
      process.env.ALLOW_LOCAL_CHECKOUT_URLS = "true";
      expect(isLocalCheckoutAllowed()).toBe(false);
    });

    test("isLocalCheckoutAllowed handles development, test, staging, and explicit flag", () => {
      delete process.env.ALLOW_LOCAL_CHECKOUT_URLS;
      process.env.APP_ENV = "development";
      expect(isLocalCheckoutAllowed()).toBe(true);

      process.env.APP_ENV = "test";
      expect(isLocalCheckoutAllowed()).toBe(true);

      process.env.APP_ENV = "stagin";
      expect(isLocalCheckoutAllowed()).toBe(false);

      process.env.APP_ENV = "staging";
      expect(isLocalCheckoutAllowed()).toBe(false);

      process.env.ALLOW_LOCAL_CHECKOUT_URLS = "true";
      expect(isLocalCheckoutAllowed()).toBe(true);

      process.env.APP_ENV = "development";
      process.env.ALLOW_LOCAL_CHECKOUT_URLS = "false";
      expect(isLocalCheckoutAllowed()).toBe(false);
    });

    test("isLoopbackHostname recognizes localhost, 127.0.0.1, [::1], and ::1", () => {
      expect(isLoopbackHostname("localhost")).toBe(true);
      expect(isLoopbackHostname("127.0.0.1")).toBe(true);
      expect(isLoopbackHostname("[::1]")).toBe(true);
      expect(isLoopbackHostname("::1")).toBe(true);
      expect(isLoopbackHostname("example.com")).toBe(false);
      expect(isLoopbackHostname("127.0.0.2")).toBe(false);
    });

    test("parseAllowedCheckoutUrl enforces HTTPS in prod, loopback HTTP in non-prod, and rejects credentials/fragments/external HTTP", () => {
      process.env.APP_ENV = "development";
      delete process.env.ALLOW_LOCAL_CHECKOUT_URLS;

      expect(
        parseAllowedCheckoutUrl("http://localhost:5173/pay/return?a=1").origin,
      ).toBe("http://localhost:5173");
      expect(
        parseAllowedCheckoutUrl("http://127.0.0.1:3400/bookings/pedxo/webhook")
          .origin,
      ).toBe("http://127.0.0.1:3400");
      expect(
        parseAllowedCheckoutUrl("http://[::1]:5174/checkout").hostname,
      ).toBe("[::1]");

      expect(() =>
        parseAllowedCheckoutUrl("http://example.com/callback"),
      ).toThrow();
      expect(() =>
        parseAllowedCheckoutUrl("https://user:pass@wallet.pedxo.com/"),
      ).toThrow();
      expect(() =>
        parseAllowedCheckoutUrl("https://wallet.pedxo.com/#frag"),
      ).toThrow();
      expect(() =>
        parseAllowedCheckoutUrl("http://localhost:5173/path", {
          requireOriginOnly: true,
        }),
      ).toThrow();
      expect(() =>
        parseAllowedCheckoutUrl("http://localhost:5173/?q=1", {
          requireOriginOnly: true,
        }),
      ).toThrow();
      expect(
        parseAllowedCheckoutUrl("http://localhost:5173", {
          requireOriginOnly: true,
        }).origin,
      ).toBe("http://localhost:5173");

      process.env.APP_ENV = "production";
      expect(() =>
        parseAllowedCheckoutUrl("http://localhost:5173/pay/return"),
      ).toThrow();
      expect(
        parseAllowedCheckoutUrl("https://hangaut.pedxo.com/pay/return").origin,
      ).toBe("https://hangaut.pedxo.com");
    });

    test("getWalletCheckoutBaseUrl defaults to https://wallet.pedxo.com and normalizes trailing slashes", () => {
      delete process.env.WALLET_CHECKOUT_URL;
      process.env.APP_ENV = "production";
      expect(getWalletCheckoutBaseUrl()).toBe(DEFAULT_WALLET_CHECKOUT_URL);

      process.env.APP_ENV = "development";
      process.env.WALLET_CHECKOUT_URL = "http://localhost:5174///";
      expect(getWalletCheckoutBaseUrl()).toBe("http://localhost:5174");

      process.env.WALLET_CHECKOUT_URL = "https://wallet.pedxo.com/app/";
      expect(getWalletCheckoutBaseUrl()).toBe("https://wallet.pedxo.com/app");

      process.env.WALLET_CHECKOUT_URL = "https://wallet.pedxo.com/?foo=bar";
      expect(() => getWalletCheckoutBaseUrl()).toThrow();

      process.env.APP_ENV = "production";
      process.env.WALLET_CHECKOUT_URL = "http://localhost:5174";
      expect(() => getWalletCheckoutBaseUrl()).toThrow();
    });
  });

  describe("calculateQuotes", () => {
    test("computes locked quotes and rejects invalid or overflowing rates", () => {
      expect(calculateQuotes(250, { GBP: 0.8, EUR: 0.92, NGN: 1500 })).toEqual([
        { currency: Currency.USD, rate: 1, amount_minor: 250 },
        { currency: Currency.GBP, rate: 0.8, amount_minor: 200 },
        { currency: Currency.EUR, rate: 0.92, amount_minor: 230 },
        { currency: Currency.NGN, rate: 1500, amount_minor: 375000 },
        { currency: Currency.USDT, rate: 1, amount_minor: 250 },
        { currency: Currency.USDC, rate: 1, amount_minor: 250 },
      ]);

      expect(() =>
        calculateQuotes(100, { GBP: 0, EUR: 0.92, NGN: 1500 }),
      ).toThrow(ServiceUnavailableException);
      expect(() =>
        calculateQuotes(100, { GBP: -1, EUR: 0.92, NGN: 1500 }),
      ).toThrow(ServiceUnavailableException);
      expect(() =>
        calculateQuotes(0xffffffff, { GBP: 1, EUR: 1, NGN: 10 }),
      ).toThrow(ServiceUnavailableException);
    });
  });

  describe("CheckoutFxService", () => {
    test("uses LOCAL_DEV_USD_RATES when PEDXO_USD_RATES_URL is unset in non-production", async () => {
      delete process.env.PEDXO_USD_RATES_URL;
      process.env.APP_ENV = "development";
      delete process.env.ALLOW_LOCAL_CHECKOUT_URLS;

      const fx = new CheckoutFxService();
      const quotes = await fx.quote(1000);

      expect(quotes).toEqual(calculateQuotes(1000, { ...LOCAL_DEV_USD_RATES }));
    });

    test("throws 503 when PEDXO_USD_RATES_URL is unset in production even with ALLOW_LOCAL_CHECKOUT_URLS=true", async () => {
      delete process.env.PEDXO_USD_RATES_URL;
      process.env.APP_ENV = "production";
      process.env.ALLOW_LOCAL_CHECKOUT_URLS = "true";

      const fx = new CheckoutFxService();
      await expect(fx.quote(1000)).rejects.toThrow(ServiceUnavailableException);
    });

    test("throws 503 when PEDXO_USD_RATES_URL is unset in staging without opt-in", async () => {
      delete process.env.PEDXO_USD_RATES_URL;
      process.env.APP_ENV = "stagin";
      delete process.env.ALLOW_LOCAL_CHECKOUT_URLS;

      const fx = new CheckoutFxService();
      await expect(fx.quote(1000)).rejects.toThrow(ServiceUnavailableException);
    });

    test("supports loopback http:// PEDXO_USD_RATES_URL in non-prod and rejects it in production", async () => {
      process.env.PEDXO_USD_RATES_URL = "http://localhost:4010/rates";
      process.env.APP_ENV = "development";
      delete process.env.ALLOW_LOCAL_CHECKOUT_URLS;

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          base: "USD",
          rates: { GBP: 0.77, EUR: 0.91, NGN: 1600 },
        }),
      } as Response);

      const fx = new CheckoutFxService();
      const devQuotes = await fx.quote(500);
      expect(devQuotes).toEqual(
        calculateQuotes(500, { GBP: 0.77, EUR: 0.91, NGN: 1600 }),
      );

      // Switching env on same instance must NOT return stale cached dev quotes in prod
      process.env.APP_ENV = "production";
      await expect(fx.quote(500)).rejects.toThrow(ServiceUnavailableException);
    });

    test("never falls back to dev rates when explicit PEDXO_USD_RATES_URL fails or returns non-USD base", async () => {
      process.env.APP_ENV = "development";
      process.env.PEDXO_USD_RATES_URL = "http://localhost:4010/rates";

      const fx = new CheckoutFxService();

      global.fetch = jest.fn().mockResolvedValueOnce({
        ok: false,
        status: 500,
      } as Response);
      await expect(fx.quote(500)).rejects.toThrow(ServiceUnavailableException);

      global.fetch = jest.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({ base: "EUR", rates: { GBP: 0.85, NGN: 1700 } }),
      } as Response);
      await expect(fx.quote(500)).rejects.toThrow(ServiceUnavailableException);
    });
  });
});
