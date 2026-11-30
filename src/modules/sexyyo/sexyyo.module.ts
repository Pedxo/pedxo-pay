import { Module } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { TypeOrmModule } from "@nestjs/typeorm";
import { JwtModule } from "@nestjs/jwt";
import { User } from "../account/entities/user.entity";
import { Account } from "../account/entities/account.entity";
import { Transactions } from "../transactions/entities/transaction.entity";
import { SexyyoAuthController } from "./controllers/sexyyo-auth.controller";
import { SexyyoWalletController } from "./controllers/sexyyo-wallet.controller";
import { SexyyoTransactionController } from "./controllers/sexyyo-transaction.controller";
import { SexyyoAuthService } from "./services/sexyyo-auth.service";
import { SexyyoWalletService } from "./services/sexyyo-wallet.service";
import { SexyyoTransactionService } from "./services/sexyyo-transaction.service";
import { SexyyoJwtGuard } from "./guards/sexyyo-jwt.guard";

import { SexyyoMailService } from "./services/sexyyo-mail.service";
import { CheckoutEvent, CheckoutSession, Merchant } from "./checkout.entities";
import { CheckoutEventWorker } from "./checkout-event.worker";
import { CheckoutFxService } from "./checkout-fx.service";
import { MerchantCheckoutController, MerchantKeyGuard, PayerCheckoutController } from "./merchant-checkout.controller";
import { MerchantCheckoutService } from "./merchant-checkout.service";

@Module({
  imports: [
    TypeOrmModule.forFeature([User, Account, Transactions, Merchant, CheckoutSession, CheckoutEvent]),
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => {
        const secret =
          configService.get<string>("JWT_SECRET") || process.env.JWT_SECRET;
        if (!secret) {
          throw new Error("JWT_SECRET environment variable is required.");
        }
        return {
          secret,
          signOptions: { expiresIn: "7d" },
        };
      },
    }),
  ],
  controllers: [
    SexyyoAuthController,
    SexyyoWalletController,
    SexyyoTransactionController,
    MerchantCheckoutController,
    PayerCheckoutController,
  ],
  providers: [
    MerchantCheckoutService,
    MerchantKeyGuard,
    CheckoutFxService,
    CheckoutEventWorker,
    SexyyoAuthService,
    SexyyoWalletService,
    SexyyoTransactionService,
    SexyyoMailService,
    SexyyoJwtGuard,
  ],
  exports: [
    SexyyoAuthService,
    SexyyoWalletService,
    SexyyoTransactionService,
    SexyyoMailService,
    SexyyoJwtGuard,
  ],
})
export class SexyyoModule {}
