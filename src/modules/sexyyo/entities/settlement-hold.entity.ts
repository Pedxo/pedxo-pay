import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from "typeorm";

@Entity("wallet_settlement_holds")
@Index(["user_id", "currency", "release_at"])
export class WalletSettlementHold {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: "int" })
  user_id: number;

  @Column({ type: "int" })
  account_id: number;

  @Column({ type: "varchar", length: 8 })
  currency: string;

  @Column({ type: "decimal", precision: 12, scale: 2 })
  amount: number;

  @Column({ type: "varchar", length: 36 })
  checkout_session_id: string;

  @Column({ type: "datetime", precision: 3 })
  release_at: Date;

  @Column({ default: false })
  released: boolean;

  @CreateDateColumn({
    type: "timestamp",
    precision: 0,
    default: () => "CURRENT_TIMESTAMP(0)",
  })
  created_at: Date;
}
