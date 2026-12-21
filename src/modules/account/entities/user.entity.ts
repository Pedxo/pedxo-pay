import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  OneToMany,
  CreateDateColumn,
  UpdateDateColumn,
} from "typeorm";
import { Account } from "./account.entity";
import { Exclude } from "class-transformer";

@Entity()
export class User {
  @PrimaryGeneratedColumn()
  id: number;

  @OneToMany(() => Account, (account) => account.user, { eager: true })
  accounts: Account[];

  @Column({ unique: true })
  email: string;

  @Exclude({ toPlainOnly: true })
  @Column({ nullable: true })
  password: string;

  @Exclude({ toPlainOnly: true })
  @Column({ nullable: true })
  transaction_pin: string;

  @Column({ nullable: true })
  first_name: string;

  @Column({ nullable: true })
  last_name: string;

  @Column({ type: "varchar", length: 32, nullable: true })
  phone_number: string | null;

  @Column({ type: "varchar", length: 20, nullable: true })
  date_of_birth: string | null;

  @Column({ type: "varchar", length: 255, nullable: true })
  residential_address: string | null;

  @Column({ type: "varchar", length: 100, nullable: true })
  country_of_residence: string | null;

  @Column({ default: false })
  kyc_completed: boolean;

  @Column({ default: false })
  email_verified: boolean;

  @Column({ default: false })
  is_restricted: boolean;

  @Column({ type: "varchar", length: 255, nullable: true })
  restriction_reason: string | null;

  @Exclude({ toPlainOnly: true })
  @Column({ nullable: true })
  otp_hash: string;

  @Exclude({ toPlainOnly: true })
  @Column({ type: "bigint", nullable: true })
  otp_expires_at: number;

  @CreateDateColumn({
    type: "timestamp",
    precision: 0,
    default: () => "CURRENT_TIMESTAMP(0)",
  })
  public created_at: Date;

  @UpdateDateColumn({
    type: "timestamp",
    precision: 0,
    default: () => "CURRENT_TIMESTAMP(0)",
    onUpdate: "CURRENT_TIMESTAMP(0)",
  })
  public updated_at: Date;
}
