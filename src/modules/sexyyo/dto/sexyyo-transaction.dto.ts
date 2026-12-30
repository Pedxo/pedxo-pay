import { IsEnum, IsIn, IsNotEmpty, IsNumber, IsOptional, IsPositive, IsString, IsUUID, Length, MaxLength, Min } from "class-validator";
import { Currency } from "src/modules/account/dto/account.dto";

export const FX_CURRENCIES = [
  Currency.USD,
  Currency.NGN,
  Currency.GBP,
  Currency.EUR,
  Currency.USDT,
  Currency.USDC,
] as const;

export class SexyyoCheckoutDto {
  @IsNumber()
  @IsPositive({ message: "Checkout amount must be greater than zero." })
  amount: number;

  @IsEnum(Currency, { message: "Currency must be one of: NGN, USD, GBP, EUR, USDT, USDC" })
  currency: Currency;

  @IsNotEmpty({ message: "Order ID or checkout reference is required." })
  order_id: string;

  @IsOptional()
  narration?: string;

  @IsNotEmpty({ message: "Transaction PIN is required." })
  @Length(4, 6, { message: "PIN must be between 4 and 6 digits." })
  pin: string;
}

export class SexyyoDepositDto {
  @IsNotEmpty()
  account_number: string;

  @IsNumber()
  @IsPositive()
  amount: number;

  @IsEnum(Currency)
  currency: Currency;

  @IsOptional()
  reference?: string;

  @IsOptional()
  narration?: string;
}

export class SexyyoTransferDto {
  @IsNotEmpty()
  recipient_account_number: string;

  @IsNumber()
  @IsPositive()
  amount: number;

  @IsEnum(Currency)
  currency: Currency;

  @IsOptional()
  narration?: string;

  @IsNotEmpty({ message: "Transaction PIN is required." })
  @Length(4, 6, { message: "PIN must be between 4 and 6 digits." })
  pin: string;
}

export class SexyyoWithdrawDto {
  @IsEnum(Currency)
  currency: Currency;

  @IsNumber()
  @IsPositive()
  amount: number;

  @IsNotEmpty()
  destination_type: "bank" | "crypto";

  @IsNotEmpty()
  destination_account: string; // Bank account number or crypto wallet address

  @IsOptional()
  bank_name?: string;

  @IsOptional()
  @IsString()
  bank_code?: string;

  @IsOptional()
  @IsString()
  account_name?: string;

  @IsOptional()
  @IsString()
  routing_number?: string;

  @IsOptional()
  crypto_network?: string; // Solana, Ethereum, Polygon

  @IsOptional()
  narration?: string;

  @IsNotEmpty({ message: "Transaction PIN is required." })
  @Length(4, 6, { message: "PIN must be between 4 and 6 digits." })
  pin: string;
}

export class CreateBeneficiaryDto {
  @IsNotEmpty({ message: "Recipient account number or email is required." })
  @IsString()
  recipient_query: string;

  @IsEnum(Currency)
  currency: Currency;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  nickname?: string;
}

export class CreateFxQuoteDto {
  @IsIn(FX_CURRENCIES, {
    message: "Source currency must be one of: USD, NGN, GBP, EUR, USDT, USDC",
  })
  from_currency: Currency;

  @IsIn(FX_CURRENCIES, {
    message: "Target currency must be one of: USD, NGN, GBP, EUR, USDT, USDC",
  })
  to_currency: Currency;

  @IsNumber()
  @Min(0.01, { message: "Conversion amount must be at least 0.01." })
  amount: number;
}

export class ExecuteFxConversionDto {
  @IsUUID()
  quote_id: string;

  @IsNotEmpty({ message: "Transaction PIN is required." })
  @Length(4, 6, { message: "PIN must be between 4 and 6 digits." })
  pin: string;
}
