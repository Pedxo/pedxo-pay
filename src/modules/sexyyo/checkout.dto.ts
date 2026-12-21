import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  IsArray,
  IsEmail,
  IsISO8601,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  Min,
  ValidateNested,
} from "class-validator";
import { Currency } from "../account/dto/account.dto";
import { WALLET_CURRENCIES } from "./utils/wallet-currencies";

export class CheckoutItemDto {
  @IsString()
  @Length(1, 120)
  name: string;

  @IsInt()
  @Min(1)
  @Max(10000)
  quantity: number;
}

export class CheckoutSplitDto {
  @IsEmail()
  recipient_email: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10000)
  platform_fee_bps?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(90)
  settlement_hold_days?: number;
}

export class CreateCheckoutDto {
  @Matches(/^[a-zA-Z0-9_-]{1,100}$/)
  merchant_order_id: string;

  @IsInt()
  @Min(1)
  @Max(0xffffffff)
  usd_amount_minor: number;

  @IsString()
  @Length(1, 180)
  description: string;

  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => CheckoutItemDto)
  items: CheckoutItemDto[];

  @IsISO8601({ strict: true })
  expires_at: string;

  @IsString()
  @Length(1, 2048)
  success_url: string;

  @IsString()
  @Length(1, 2048)
  cancel_url: string;

  @IsOptional()
  @IsString()
  @Length(1, 255)
  merchant_note?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => CheckoutSplitDto)
  split?: CheckoutSplitDto;
}

export class PayCheckoutDto {
  @IsIn(WALLET_CURRENCIES)
  currency: Currency;

  @Matches(/^\d{4,6}$/)
  pin: string;
}

export class VerifyRecipientCredentialsDto {
  @IsEmail({}, { message: "Please provide a valid Pedxo Pay email address." })
  email: string;

  @IsString()
  @Length(1, 256, { message: "Pedxo Pay password is required." })
  password: string;
}
