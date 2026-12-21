import {
  CheckoutSession,
  CreateCheckoutSessionInput,
  PedxoPayConfig,
  PedxoPayError,
  WebhookEvent,
} from "./types";
import { parsePedxoWebhookEvent, verifyPedxoWebhookSignature } from "./webhook";

const DEFAULT_BASE_URL = "https://pedxo-pay-702a.onrender.com";

export class PedxoPay {
  private readonly merchantKey: string;
  private readonly webhookSecret: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(config: PedxoPayConfig) {
    if (!config?.merchantKey || !config.merchantKey.trim()) {
      throw new PedxoPayError("PedxoPay requires a non-empty merchantKey.");
    }
    this.merchantKey = config.merchantKey.trim();
    this.webhookSecret = (config.webhookSecret || "").trim();
    this.baseUrl = (config.baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, "");
    this.timeoutMs = config.timeoutMs ?? 15000;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          "Content-Type": "application/json",
          "X-Pedxo-Merchant-Key": this.merchantKey,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new PedxoPayError(
        `Unable to reach Pedxo Pay API: ${err instanceof Error ? err.message : String(err)}`,
        503,
        err,
      );
    }

    const text = await response.text();
    let parsed: any = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { message: text };
    }

    if (!response.ok) {
      const msg = Array.isArray(parsed?.message)
        ? parsed.message[0]
        : parsed?.message || `Pedxo Pay API error (${response.status})`;
      throw new PedxoPayError(msg, response.status, parsed);
    }

    return parsed as T;
  }

  readonly checkout = {
    createSession: (input: CreateCheckoutSessionInput): Promise<CheckoutSession> =>
      this.request<CheckoutSession>("POST", "/sexyyo/merchant/checkout-sessions", input),

    getSession: (sessionId: string): Promise<CheckoutSession> =>
      this.request<CheckoutSession>(
        "GET",
        `/sexyyo/merchant/checkout-sessions/${encodeURIComponent(sessionId)}`,
      ),

    cancelSession: (sessionId: string): Promise<CheckoutSession> =>
      this.request<CheckoutSession>(
        "POST",
        `/sexyyo/merchant/checkout-sessions/${encodeURIComponent(sessionId)}/cancel`,
      ),

    refundSession: (sessionId: string): Promise<CheckoutSession> =>
      this.request<CheckoutSession>(
        "POST",
        `/sexyyo/merchant/checkout-sessions/${encodeURIComponent(sessionId)}/refund`,
      ),

    verifyRecipient: (
      email: string,
    ): Promise<{ verified: boolean; email: string; name: string }> =>
      this.request<{ verified: boolean; email: string; name: string }>(
        "GET",
        `/sexyyo/merchant/checkout-sessions/verify-recipient?email=${encodeURIComponent(email)}`,
      ),
  };

  readonly webhooks = {
    verifySignature: (
      rawBody: string | Buffer,
      signatureHeader: string | undefined,
      toleranceSeconds = 300,
    ): boolean => {
      if (!this.webhookSecret) {
        throw new PedxoPayError("webhookSecret must be configured to verify webhooks.");
      }
      return verifyPedxoWebhookSignature(
        rawBody,
        signatureHeader,
        this.webhookSecret,
        toleranceSeconds,
      );
    },

    parseEvent: (
      rawBody: string | Buffer,
      signatureHeader: string | undefined,
      toleranceSeconds = 300,
    ): WebhookEvent => {
      if (!this.webhookSecret) {
        throw new PedxoPayError("webhookSecret must be configured to parse webhooks.");
      }
      return parsePedxoWebhookEvent(
        rawBody,
        signatureHeader,
        this.webhookSecret,
        toleranceSeconds,
      );
    },
  };
}
