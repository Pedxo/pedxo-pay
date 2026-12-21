import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryColumn,
} from "typeorm";

@Entity("fx_conversion_quotes")
@Index(["user_id", "expires_at"])
export class FxConversionQuote {
  @PrimaryColumn({ type: "varchar", length: 36 })
  id: string;

  @Column({ type: "int" })
  user_id: number;

  @Column({ type: "varchar", length: 8 })
  from_currency: string;

  @Column({ type: "varchar", length: 8 })
  to_currency: string;

  @Column({ type: "decimal", precision: 14, scale: 2 })
  from_amount: number;

  @Column({ type: "decimal", precision: 18, scale: 8 })
  market_rate: number;

  @Column({ type: "decimal", precision: 18, scale: 8 })
  effective_rate: number;

  @Column({ type: "int", default: 60 })
  fee_bps: number;

  @Column({ type: "decimal", precision: 14, scale: 2 })
  fee_amount: number;

  @Column({ type: "decimal", precision: 14, scale: 2 })
  to_amount: number;

  @Column({ type: "datetime", precision: 3 })
  expires_at: Date;

  @Column({ default: false })
  used: boolean;

  @Column({ type: "varchar", length: 64, nullable: true })
  payment_ref: string | null;

  @CreateDateColumn({
    type: "timestamp",
    precision: 0,
    default: () => "CURRENT_TIMESTAMP(0)",
  })
  created_at: Date;
}
