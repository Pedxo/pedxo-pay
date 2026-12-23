import { Module } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { TypeOrmModule } from "@nestjs/typeorm";
import { JwtModule } from "@nestjs/jwt";
import { User } from "../account/entities/user.entity";
import { Account } from "../account/entities/account.entity";
import { Transactions } from "../transactions/entities/transaction.entity";
import { AdminUser } from "./entities/admin-user.entity";
import { Beneficiary } from "./entities/beneficiary.entity";
import { WalletSettlementHold } from "./entities/settlement-hold.entity";
import { FxConversionQuote } from "./entities/fx-conversion-quote.entity";
import { SexyyoAuthController } from "./controllers/sexyyo-auth.controller";
import { SexyyoWalletController } from "./controllers/sexyyo-wallet.controller";
import { SexyyoTransactionController } from "./controllers/sexyyo-transaction.controller";
import { SexyyoAdminController } from "./controllers/sexyyo-admin.controller";
import { SexyyoDeveloperController } from "./controllers/sexyyo-developer.controller";
import { SexyyoAuthService } from "./services/sexyyo-auth.service";
import { SexyyoWalletService } from "./services/sexyyo-wallet.service";
import { SexyyoTransactionService } from "./services/sexyyo-transaction.service";
import { SexyyoAdminService } from "./services/sexyyo-admin.service";
import { SexyyoDeveloperService } from "./services/sexyyo-developer.service";
import { SexyyoJwtGuard } from "./guards/sexyyo-jwt.guard";
import { AdminJwtGuard } from "./guards/admin-jwt.guard";

import { SexyyoMailService } from "./services/sexyyo-mail.service";
import { NigerianBanksService } from "./services/nigerian-banks.service";
import { CheckoutEvent, CheckoutSession, Merchant } from "./checkout.entities";
import { CheckoutEventWorker } from "./checkout-event.worker";
import { CheckoutFxService } from "./checkout-fx.service";
import { MerchantCheckoutController, MerchantKeyGuard, PayerCheckoutController } from "./merchant-checkout.controller";
import { MerchantCheckoutService } from "./merchant-checkout.service";

@Module({
  imports: [
    TypeOrmModule.forFeature([User, Account, Transactions, AdminUser, Beneficiary, WalletSettlementHold, FxConversionQuote, Merchant, CheckoutSession, CheckoutEvent]),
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
    SexyyoAdminController,
    SexyyoDeveloperController,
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
    SexyyoAdminService,
    SexyyoDeveloperService,
    SexyyoMailService,
    NigerianBanksService,
    SexyyoJwtGuard,
    AdminJwtGuard,
  ],
  exports: [
    SexyyoAuthService,
    SexyyoWalletService,
    SexyyoTransactionService,
    SexyyoMailService,
    NigerianBanksService,
    SexyyoJwtGuard,
  ],
})
export class SexyyoModule {}
