import {
  Equals,
  IsBoolean,
  IsEmail,
  IsEnum,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
} from "class-validator";
import { Currency } from "src/modules/account/dto/account.dto";

export class AdminLoginDto {
  @IsEmail()
  email: string;

  @IsString()
  @MinLength(8)
  password: string;
}

export class AdminBootstrapDto {
  @IsEmail()
  email: string;

  @IsString()
  @MinLength(8)
  password: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  full_name?: string;
}

export class RestrictTargetDto {
  @IsBoolean()
  is_restricted: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  reason?: string;
}

export class AdminTopUpDto {
  @IsNotEmpty()
  @IsString()
  account_number: string;

  @IsEnum(Currency)
  currency: Currency;

  @IsNumber()
  @Min(0.01)
  amount: number;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  narration?: string;
}

export class AdminRefundTransactionDto {
  @IsBoolean()
  @Equals(true, {
    message: "Admin reconfirmation is required before executing a refund.",
  })
  confirmed: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  reason?: string;
}

export class AdminDirectRefundDto {
  @IsNotEmpty()
  @IsString()
  from_account_number: string;

  @IsNotEmpty()
  @IsString()
  to_account_number: string;

  @IsEnum(Currency)
  currency: Currency;

  @IsNumber()
  @Min(0.01)
  amount: number;

  @IsBoolean()
  @Equals(true, {
    message: "Admin reconfirmation is required before executing a refund.",
  })
  confirmed: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  reason?: string;
}
