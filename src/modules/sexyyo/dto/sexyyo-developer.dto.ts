import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsOptional,
  IsString,
  Length,
  Matches,
} from "class-validator";

export class RegisterMerchantDto {
  @IsString()
  @Length(2, 100)
  name: string;

  @IsOptional()
  @Matches(/^[a-z0-9-]{2,64}$/, {
    message:
      "Slug must be 2-64 characters using lowercase letters, numbers, and hyphens.",
  })
  slug?: string;

  @IsOptional()
  @IsString()
  @Length(0, 2048)
  webhook_url?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @IsString({ each: true })
  return_origins: string[];
}

export class UpdateMerchantDto {
  @IsOptional()
  @IsString()
  @Length(2, 100)
  name?: string;

  @IsOptional()
  @IsString()
  @Length(0, 2048)
  webhook_url?: string;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @IsString({ each: true })
  return_origins?: string[];
}

export class RotateMerchantKeysDto {
  @IsOptional()
  @IsBoolean()
  rotate_api_key?: boolean;

  @IsOptional()
  @IsBoolean()
  rotate_webhook_secret?: boolean;
}
