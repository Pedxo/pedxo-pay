export const DEFAULT_WALLET_CHECKOUT_URL = "https://wallet.pedxo.com";

export const LOCAL_DEV_USD_RATES: Readonly<Record<string, number>> =
  Object.freeze({
    GBP: 0.79,
    EUR: 0.92,
    NGN: 1500,
  });

export interface ParseAllowedCheckoutUrlOptions {
  requireOriginOnly?: boolean;
  allowHttpLocalhost?: boolean;
}

export function isProductionCheckoutEnv(): boolean {
  const appEnv = (process.env.APP_ENV || "").trim().toLowerCase();
  if (appEnv === "production") return true;
  if (!appEnv && (process.env.NODE_ENV || "").trim().toLowerCase() === "production") {
    return true;
  }
  return false;
}

export function isLocalCheckoutAllowed(): boolean {
  if (isProductionCheckoutEnv()) return false;
  const flag = process.env.ALLOW_LOCAL_CHECKOUT_URLS?.trim().toLowerCase();
  if (flag === "true" || flag === "1") return true;
  if (flag === "false" || flag === "0") return false;
  const appEnv = (process.env.APP_ENV || "").trim().toLowerCase();
  return appEnv === "" || appEnv === "development" || appEnv === "test";
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "[::1]" ||
    normalized === "::1"
  );
}

export function parseAllowedCheckoutUrl(
  value: string,
  options?: ParseAllowedCheckoutUrlOptions,
): URL {
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.hash ||
    url.href.length > 2048
  ) {
    throw new Error(
      "Checkout URLs must not contain embedded credentials, fragments, or exceed 2048 characters.",
    );
  }
  const allowHttp = options?.allowHttpLocalhost ?? isLocalCheckoutAllowed();
  const isHttps = url.protocol === "https:";
  const isLoopbackHttp =
    allowHttp &&
    url.protocol === "http:" &&
    isLoopbackHostname(url.hostname);
  if (!isHttps && !isLoopbackHttp) {
    throw new Error(
      "Use HTTPS URLs (or http://localhost in non-production local mode).",
    );
  }
  if (options?.requireOriginOnly && (url.pathname !== "/" || url.search)) {
    throw new Error("Supply origins without a path or query.");
  }
  return url;
}

export function getWalletCheckoutBaseUrl(): string {
  const raw =
    process.env.WALLET_CHECKOUT_URL?.trim() || DEFAULT_WALLET_CHECKOUT_URL;
  const url = parseAllowedCheckoutUrl(raw);
  if (url.search) {
    throw new Error("WALLET_CHECKOUT_URL must not contain query parameters.");
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}
