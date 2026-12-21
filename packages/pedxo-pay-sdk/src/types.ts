export type CheckoutStatus =
  | "pending"
  | "paid"
  | "expired"
  | "cancelled"
  | "refunded";

export type WebhookEventType =
  | "checkout.paid"
  | "checkout.expired"
  | "checkout.cancelled"
  | "checkout.refunded";

export interface PedxoPayConfig {
  merchantKey: string;
  webhookSecret?: string;
  baseUrl?: string;
  timeoutMs?: number;
}

export interface CheckoutItem {
  name: string;
  quantity: number;
}

export interface CheckoutSplitConfig {
  recipient_email: string;
  platform_fee_bps?: number;
  settlement_hold_days?: number;
}

export interface CreateCheckoutSessionInput {
  merchant_order_id: string;
  usd_amount_minor: number;
  description: string;
  items: CheckoutItem[];
  expires_at: string;
  success_url: string;
  cancel_url: string;
  split?: CheckoutSplitConfig;
}

export interface CheckoutQuote {
  currency: string;
  rate: number;
  amount_minor: number;
}

export interface CheckoutSession {
  id: string;
  merchant_slug?: string;
  merchant_order_id: string;
  usd_amount_minor: number;
  description: string;
  items: CheckoutItem[];
  quotes?: CheckoutQuote[];
  status: CheckoutStatus;
  expires_at: string;
  success_url: string;
  cancel_url: string;
  paid_currency?: string | null;
  paid_amount_minor?: number | null;
  payment_reference?: string | null;
  paid_at?: string | null;
  checkout_url: string;
  created_at?: string;
}

export interface WebhookEvent<T = CheckoutSession> {
  id: string;
  type: WebhookEventType | string;
  data: T;
}

export class PedxoPayError extends Error {
  readonly statusCode?: number;
  readonly details?: unknown;

  constructor(message: string, statusCode?: number, details?: unknown) {
    super(message);
    this.name = "PedxoPayError";
    this.statusCode = statusCode;
    this.details = details;
  }
}
