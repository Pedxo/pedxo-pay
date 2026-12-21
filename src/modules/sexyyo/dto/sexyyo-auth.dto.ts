import { IsEmail, IsNotEmpty, IsOptional, IsString, Length, Matches, MaxLength, MinLength } from "class-validator";

export class SexyyoRegisterDto {
  @IsEmail({}, { message: "Please provide a valid email address." })
  email: string;

  @IsNotEmpty()
  @MinLength(8, { message: "Password must be at least 8 characters long." })
  password: string;

  @IsOptional()
  first_name?: string;

  @IsOptional()
  last_name?: string;

  @IsOptional()
  @Length(6, 6, { message: "PIN must be exactly 6 digits." })
  transaction_pin?: string;

  @IsOptional()
  @Length(6, 6, { message: "PIN must be exactly 6 digits." })
  pin?: string;
}

export class SexyyoLoginDto {
  @IsEmail({}, { message: "Please provide a valid email address." })
  email: string;

  @IsNotEmpty()
  password: string;
}

export class SexyyoSetPinDto {
  @IsNotEmpty()
  @Length(6, 6, { message: "PIN must be exactly 6 digits." })
  pin: string;

  @IsOptional()
  @Matches(/^\d{4,6}$/, { message: "Current PIN must be 4 to 6 digits." })
  current_pin?: string;
}

export class SexyyoVerifyOtpDto {
  @IsEmail()
  email: string;

  @IsNotEmpty()
  otp: string;
}

export class SexyyoForgotPasswordDto {
  @IsEmail({}, { message: "Please provide a valid email address." })
  email: string;
}

export class SexyyoResetPasswordDto {
  @IsEmail({}, { message: "Please provide a valid email address." })
  email: string;

  @IsNotEmpty({ message: "Verification code is required." })
  otp: string;

  @IsNotEmpty()
  @MinLength(8, { message: "Password must be at least 8 characters long." })
  new_password: string;
}

export class SexyyoUpdateProfileDto {
  @IsOptional()
  @IsString()
  @MaxLength(60)
  first_name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  last_name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  phone_number?: string;

  @IsOptional()
  @IsString()
  @Matches(/^$|^\d{4}-\d{2}-\d{2}$/, {
    message: "Date of birth must be in YYYY-MM-DD format.",
  })
  date_of_birth?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  residential_address?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  country_of_residence?: string;
}
