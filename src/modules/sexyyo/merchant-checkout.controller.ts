import {
  Body,
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  HttpCode,
  Injectable,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import { createHash } from "node:crypto";
import { Request } from "express";
import { DataSource } from "typeorm";
import { User } from "../account/entities/user.entity";
import {
  CreateCheckoutDto,
  PayCheckoutDto,
  VerifyRecipientCredentialsDto,
} from "./checkout.dto";
import { Merchant } from "./checkout.entities";
import { CurrentUser } from "./guards/current-user.decorator";
import { SexyyoJwtGuard } from "./guards/sexyyo-jwt.guard";
import { MerchantCheckoutService } from "./merchant-checkout.service";

type MerchantRequest = Request & { merchant: Merchant };

@Injectable()
export class MerchantKeyGuard implements CanActivate {
  constructor(private readonly database: DataSource) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<MerchantRequest>();
    const key = request.get("X-Pedxo-Merchant-Key");
    if (!key || !/^[A-Za-z0-9_-]{43}$/.test(key))
      throw new UnauthorizedException();
    const merchant = await this.database
      .getRepository(Merchant)
      .findOneBy({
        api_key_hash: createHash("sha256").update(key).digest("hex"),
      });
    if (!merchant) throw new UnauthorizedException();
    request.merchant = merchant;
    return true;
  }
}

@Controller("sexyyo/merchant/checkout-sessions")
@UseGuards(MerchantKeyGuard)
export class MerchantCheckoutController {
  constructor(private readonly checkout: MerchantCheckoutService) {}

  @Post()
  create(@Req() request: MerchantRequest, @Body() dto: CreateCheckoutDto) {
    return this.checkout.create(request.merchant, dto);
  }

  @Get("verify-recipient")
  verifyRecipient(@Query("email") email: string) {
    return this.checkout.verifyRecipient(email);
  }

  @Post("verify-recipient")
  @HttpCode(200)
  verifyRecipientCredentials(@Body() dto: VerifyRecipientCredentialsDto) {
    return this.checkout.verifyRecipientCredentials(dto.email, dto.password);
  }

  @Get(":id")
  get(@Req() request: MerchantRequest, @Param("id", ParseUUIDPipe) id: string) {
    return this.checkout.get(request.merchant, id);
  }

  @Post(":id/cancel")
  @HttpCode(200)
  cancel(
    @Req() request: MerchantRequest,
    @Param("id", ParseUUIDPipe) id: string,
  ) {
    return this.checkout.cancel(request.merchant, id);
  }

  @Post(":id/refund")
  @HttpCode(200)
  refund(
    @Req() request: MerchantRequest,
    @Param("id", ParseUUIDPipe) id: string,
  ) {
    return this.checkout.refund(request.merchant, id);
  }
}

@Controller("sexyyo/checkout/sessions")
@UseGuards(SexyyoJwtGuard)
export class PayerCheckoutController {
  constructor(private readonly checkout: MerchantCheckoutService) {}

  @Get("verify-recipient")
  verifyRecipient(@Query("email") email: string) {
    return this.checkout.verifyRecipient(email);
  }

  @Post("verify-recipient")
  @HttpCode(200)
  verifyRecipientCredentials(@Body() dto: VerifyRecipientCredentialsDto) {
    return this.checkout.verifyRecipientCredentials(dto.email, dto.password);
  }

  @Get(":id")
  get(@CurrentUser() user: User, @Param("id", ParseUUIDPipe) id: string) {
    return this.checkout.getForPayer(user, id);
  }

  @Post(":id/pay")
  @HttpCode(200)
  pay(
    @CurrentUser() user: User,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() dto: PayCheckoutDto,
  ) {
    return this.checkout.pay(user, id, dto);
  }

  @Post(":id/cancel")
  @HttpCode(200)
  cancel(@CurrentUser() user: User, @Param("id", ParseUUIDPipe) id: string) {
    return this.checkout.cancelByPayer(user, id);
  }
}
