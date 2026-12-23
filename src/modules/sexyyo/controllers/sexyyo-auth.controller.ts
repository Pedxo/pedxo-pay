import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Patch,
  Post,
  UseGuards,
} from "@nestjs/common";
import { SexyyoAuthService } from "../services/sexyyo-auth.service";
import {
  SexyyoForgotPasswordDto,
  SexyyoLoginDto,
  SexyyoRegisterDto,
  SexyyoResetPasswordDto,
  SexyyoSetPinDto,
  SexyyoUpdateProfileDto,
  SexyyoVerifyOtpDto,
} from "../dto/sexyyo-auth.dto";
import { SexyyoJwtGuard } from "../guards/sexyyo-jwt.guard";
import { CurrentUser } from "../guards/current-user.decorator";
import { User } from "src/modules/account/entities/user.entity";
import { fetchCountriesCatalog } from "../utils/countries";

@Controller("sexyyo/auth")
export class SexyyoAuthController {
  constructor(private readonly authService: SexyyoAuthService) {}

  @Get("countries")
  async getCountries() {
    const countries = await fetchCountriesCatalog();
    return { countries };
  }

  @Post("register")
  @HttpCode(HttpStatus.CREATED)
  async register(@Body() dto: SexyyoRegisterDto) {
    return this.authService.register(dto);
  }

  @Post("login")
  @HttpCode(HttpStatus.OK)
  async login(@Body() dto: SexyyoLoginDto) {
    return this.authService.login(dto);
  }

  @Get("me")
  @UseGuards(SexyyoJwtGuard)
  async getMe(@CurrentUser() user: User) {
    return this.authService.getMe(user.id);
  }

  @Patch("profile")
  @UseGuards(SexyyoJwtGuard)
  async updateProfile(
    @CurrentUser() user: User,
    @Body() dto: SexyyoUpdateProfileDto,
  ) {
    return this.authService.updateProfile(user.id, dto);
  }

  @Post("pin")
  @UseGuards(SexyyoJwtGuard)
  @HttpCode(HttpStatus.OK)
  async setPin(@CurrentUser() user: User, @Body() dto: SexyyoSetPinDto) {
    return this.authService.setPin(user.id, dto);
  }

  @Post("send-otp")
  @HttpCode(HttpStatus.OK)
  async sendOtp(@Body("email") email: string) {
    return this.authService.sendOtp(email);
  }

  @Post("verify-otp")
  @HttpCode(HttpStatus.OK)
  async verifyOtp(@Body() dto: SexyyoVerifyOtpDto) {
    return this.authService.verifyOtp(dto.email, dto.otp);
  }

  @Post("forgot-password")
  @HttpCode(HttpStatus.OK)
  async forgotPassword(@Body() dto: SexyyoForgotPasswordDto) {
    return this.authService.forgotPassword(dto.email);
  }

  @Post("reset-password")
  @HttpCode(HttpStatus.OK)
  async resetPassword(@Body() dto: SexyyoResetPasswordDto) {
    return this.authService.resetPassword(dto.email, dto.otp, dto.new_password);
  }
}
