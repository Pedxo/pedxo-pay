import { Column, Entity, Index, PrimaryColumn } from "typeorm";
import { Currency } from "../account/dto/account.dto";

export interface CheckoutQuote {
  currency: Currency;
  rate: number;
  amount_minor: number;
}

@Entity("wallet_merchant")
export class Merchant {
  @PrimaryColumn({ type: "varchar", length: 64 })
  slug: string;

  @Column({ length: 100 })
  name: string;

  @Column({ length: 64, unique: true })
  api_key_hash: string;

  @Column({ length: 2048 })
  webhook_url: string;

  @Column({ length: 255 })
  webhook_secret: string;

  @Column({ type: "json" })
  return_origins: string[];

  @Column({ type: "int" })
  owner_id: number;
}

@Entity("wallet_checkout_session")
@Index(["merchant_slug", "merchant_order_id"], { unique: true })
@Index(["status", "expires_at"])
export class CheckoutSession {
  @PrimaryColumn({ type: "varchar", length: 36 })
  id: string;

  @Column({ length: 64 })
  merchant_slug: string;

  @Column({ length: 100 })
  merchant_order_id: string;

  @Column({ type: "int", unsigned: true })
  usd_amount_minor: number;

  @Column({ length: 180 })
  description: string;

  @Column({ type: "json" })
  items: { name: string; quantity: number }[];

  @Column({ type: "json" })
  quotes: CheckoutQuote[];

  @Column({ type: "varchar", length: 12, default: "pending" })
  status: "pending" | "paid" | "expired" | "cancelled" | "refunded";

  @Column({ type: "datetime", precision: 3 })
  expires_at: Date;

  @Column({ length: 2048 })
  success_url: string;

  @Column({ length: 2048 })
  cancel_url: string;

  @Column({ type: "int", nullable: true })
  payer_id: number | null;

  @Column({ type: "varchar", length: 4, nullable: true })
  paid_currency: Currency | null;

  @Column({ type: "int", unsigned: true, nullable: true })
  paid_amount_minor: number | null;

  @Column({ type: "varchar", length: 36, nullable: true })
  payment_reference: string | null;

  @Column({ type: "datetime", precision: 3, nullable: true })
  paid_at: Date | null;

  @Column({ type: "varchar", length: 255, nullable: true })
  split_recipient_email: string | null;

  @Column({ type: "int", unsigned: true, nullable: true })
  platform_fee_bps: number | null;

  @Column({ type: "int", unsigned: true, nullable: true })
  settlement_hold_days: number | null;

  @Column({ type: "varchar", length: 255, nullable: true })
  merchant_note: string | null;
}

@Entity("wallet_checkout_event")
@Index(["next_attempt_at"])
export class CheckoutEvent {
  @PrimaryColumn({ type: "varchar", length: 36 })
  id: string;

  @Column({ length: 64 })
  merchant_slug: string;

  @Column({ type: "json" })
  payload: Record<string, unknown>;

  @Column({ type: "int", default: 0 })
  attempts: number;

  @Column({ type: "datetime", precision: 3, nullable: true })
  next_attempt_at: Date | null;
}
