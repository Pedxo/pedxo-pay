import { MigrationInterface, QueryRunner, Table } from "typeorm";

export class WalletMerchantCheckout1796050000000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    await runner.createTable(
      new Table({
        name: "wallet_merchant",
        columns: [
          { name: "slug", type: "varchar", length: "64", isPrimary: true },
          { name: "name", type: "varchar", length: "100" },
          {
            name: "api_key_hash",
            type: "varchar",
            length: "64",
            isUnique: true,
          },
          { name: "webhook_url", type: "varchar", length: "2048" },
          { name: "webhook_secret", type: "varchar", length: "255" },
          { name: "return_origins", type: "json" },
          { name: "owner_id", type: "int" },
        ],
      }),
      true,
    );
    await runner.createTable(
      new Table({
        name: "wallet_checkout_session",
        columns: [
          { name: "id", type: "varchar", length: "36", isPrimary: true },
          { name: "merchant_slug", type: "varchar", length: "64" },
          { name: "merchant_order_id", type: "varchar", length: "100" },
          { name: "usd_amount_minor", type: "int", unsigned: true },
          { name: "description", type: "varchar", length: "180" },
          { name: "items", type: "json" },
          { name: "quotes", type: "json" },
          {
            name: "status",
            type: "varchar",
            length: "12",
            default: "'pending'",
          },
          { name: "expires_at", type: "datetime", precision: 3 },
          { name: "success_url", type: "varchar", length: "2048" },
          { name: "cancel_url", type: "varchar", length: "2048" },
          { name: "payer_id", type: "int", isNullable: true },
          {
            name: "paid_currency",
            type: "varchar",
            length: "4",
            isNullable: true,
          },
          {
            name: "paid_amount_minor",
            type: "int",
            unsigned: true,
            isNullable: true,
          },
          {
            name: "payment_reference",
            type: "varchar",
            length: "36",
            isNullable: true,
          },
          { name: "paid_at", type: "datetime", precision: 3, isNullable: true },
        ],
        indices: [
          {
            columnNames: ["merchant_slug", "merchant_order_id"],
            isUnique: true,
          },
          { columnNames: ["status", "expires_at"] },
        ],
      }),
      true,
    );
    await runner.createTable(
      new Table({
        name: "wallet_checkout_event",
        columns: [
          { name: "id", type: "varchar", length: "36", isPrimary: true },
          { name: "merchant_slug", type: "varchar", length: "64" },
          { name: "payload", type: "json" },
          { name: "attempts", type: "int", default: 0 },
          {
            name: "next_attempt_at",
            type: "datetime",
            precision: 3,
            isNullable: true,
          },
        ],
        indices: [{ columnNames: ["next_attempt_at"] }],
      }),
      true,
    );
  }

  async down() {
    throw new Error(
      "Wallet checkout tables contain financial records and must not be dropped by rollback.",
    );
  }
}
