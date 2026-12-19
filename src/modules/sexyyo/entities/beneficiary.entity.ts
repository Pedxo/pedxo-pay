import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  Index,
} from "typeorm";

@Entity("sexyyo_beneficiaries")
@Index(["user_id", "currency"])
export class Beneficiary {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: "int" })
  user_id: number;

  @Column({ type: "int" })
  recipient_user_id: number;

  @Column({ type: "varchar", length: 64 })
  recipient_account_number: string;

  @Column({ type: "varchar", length: 160 })
  recipient_name: string;

  @Column({ type: "varchar", length: 160, nullable: true })
  recipient_email: string | null;

  @Column({ type: "varchar", length: 16 })
  currency: string;

  @Column({ type: "varchar", length: 80, nullable: true })
  nickname: string | null;

  @CreateDateColumn({
    type: "timestamp",
    precision: 0,
    default: () => "CURRENT_TIMESTAMP(0)",
  })
  created_at: Date;
}
