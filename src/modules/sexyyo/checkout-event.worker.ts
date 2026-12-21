import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from "@nestjs/common";
import { createHmac } from "node:crypto";
import { DataSource, LessThanOrEqual } from "typeorm";
import { CheckoutEvent, CheckoutSession, Merchant } from "./checkout.entities";
import { MerchantCheckoutService } from "./merchant-checkout.service";

export function checkoutSignature(
  body: string,
  timestamp: number,
  secret: string,
) {
  return `t=${timestamp},v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

@Injectable()
export class CheckoutEventWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CheckoutEventWorker.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly database: DataSource,
    private readonly checkout: MerchantCheckoutService,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.tick(), 5000);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  private async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const cutoff = new Date();
      const expired = await this.database
        .getRepository(CheckoutSession)
        .find({
          where: { status: "pending", expires_at: LessThanOrEqual(cutoff) },
          order: { expires_at: "ASC" },
          take: 25,
        });
      for (const session of expired) await this.checkout.expire(session.id);
      const repository = this.database.getRepository(CheckoutEvent);
      const events = await repository.find({
        where: { next_attempt_at: LessThanOrEqual(cutoff) },
        order: { next_attempt_at: "ASC" },
        take: 25,
      });
      await Promise.all(
        events.map(async (event) => {
          const attempts = event.attempts + 1;
          const retryAt = new Date(
            Date.now() + Math.min(3600, 10 * 2 ** Math.min(attempts, 9)) * 1000,
          );
          const claim = await repository.update(
            {
              id: event.id,
              attempts: event.attempts,
              next_attempt_at: LessThanOrEqual(cutoff),
            },
            { attempts, next_attempt_at: retryAt },
          );
          if (!claim.affected) return;
          try {
            const merchant = await this.database
              .getRepository(Merchant)
              .findOneByOrFail({ slug: event.merchant_slug });
            if (!merchant.webhook_url || !merchant.webhook_url.trim()) {
              await this.database
                .getRepository(CheckoutEvent)
                .update({ id: event.id }, { next_attempt_at: null });
              return;
            }
            const body = JSON.stringify(event.payload);
            const signature = checkoutSignature(
              body,
              Math.floor(Date.now() / 1000),
              merchant.webhook_secret,
            );
            const response = await fetch(merchant.webhook_url, {
              method: "POST",
              body,
              headers: {
                "Content-Type": "application/json",
                "Pedxo-Signature": signature,
              },
              redirect: "error",
              signal: AbortSignal.timeout(5000),
            });
            if (!response.ok) throw new Error();
            await repository.update(
              { id: event.id, attempts },
              { next_attempt_at: null },
            );
          } catch {
            this.logger.warn(
              `Checkout event ${event.id} delivery will retry (attempt ${attempts}).`,
            );
          }
        }),
      );
    } catch {
      this.logger.error(
        "Checkout event processing failed; will retry on the next tick.",
      );
    } finally {
      this.running = false;
    }
  }
}
