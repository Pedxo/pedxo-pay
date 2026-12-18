import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { IsNull, Repository } from "typeorm";
import { JwtService } from "@nestjs/jwt";
import * as bcrypt from "bcrypt";
import { User } from "src/modules/account/entities/user.entity";
import { Account } from "src/modules/account/entities/account.entity";
import { AccountTypes, Currency } from "src/modules/account/dto/account.dto";
import { WALLET_CURRENCIES } from "../utils/wallet-currencies";
import {
  SexyyoLoginDto,
  SexyyoRegisterDto,
  SexyyoSetPinDto,
} from "../dto/sexyyo-auth.dto";

import { SexyyoMailService } from "./sexyyo-mail.service";
import {
  validateStrongPassword,
  validateStrongPin,
} from "../utils/credential-policy";

@Injectable()
export class SexyyoAuthService {
  private otpMap = new Map<string, { code: string; expiresAt: number }>();
  private otpLastSentMap = new Map<string, number>();
  private loginAttemptsMap = new Map<
    string,
    { count: number; lockedUntil: number; windowStart: number }
  >();
  private pinAttemptsMap = new Map<
    number,
    { count: number; lockedUntil: number }
  >();

  constructor(
    @InjectRepository(User) private userRepo: Repository<User>,
    @InjectRepository(Account) private accountRepo: Repository<Account>,
    private jwtService: JwtService,
    private mailService: SexyyoMailService
  ) {}

  private async verifyWithPedxoMain(
    cleanEmail: string,
    password: string
  ): Promise<
    | { status: "verified"; firstName: string; lastName: string }
    | { status: "unverified"; message: string }
    | { status: "invalid" }
    | { status: "unavailable" }
    | { status: "skipped" }
  > {
    if (
      process.env.PEDXO_MAIN_AUTH_SYNC === "false" ||
      (process.env.NODE_ENV === "test" && !process.env.PEDXO_MAIN_API_URL)
    ) {
      return { status: "skipped" };
    }

    const baseUrl = (
      process.env.PEDXO_MAIN_API_URL || "https://pedxo-back-project.onrender.com"
    )
      .trim()
      .replace(/\/+$/, "");

    try {
      const response = await fetch(`${baseUrl}/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: cleanEmail, password }),
        signal: AbortSignal.timeout(15000),
      });

      const data: any = await response.json().catch(() => ({}));

      if (
        response.ok &&
        data?.accessToken &&
        data?.result?.email?.toLowerCase().trim() === cleanEmail
      ) {
        return {
          status: "verified",
          firstName: data.result.firstName || "",
          lastName: data.result.lastName || "",
        };
      }

      if (
        !response.ok &&
        typeof data?.message === "string" &&
        data.message.toLowerCase().includes("verify")
      ) {
        return { status: "unverified", message: data.message };
      }

      return { status: "invalid" };
    } catch {
      return { status: "unavailable" };
    }
  }

  async register(dto: SexyyoRegisterDto) {
    const cleanEmail = dto.email.toLowerCase().trim();
    const existingUser = await this.userRepo.findOne({
      where: { email: cleanEmail },
    });

    if (existingUser) {
      if (!existingUser.password) {
        if (existingUser.is_restricted) {
          throw new ForbiddenException(
            existingUser.restriction_reason ||
              "Your account has been restricted. Please contact support."
          );
        }

        const pedxoMain = await this.verifyWithPedxoMain(cleanEmail, dto.password);
        if (pedxoMain.status === "verified") {
          const rawPin = dto.transaction_pin || dto.pin;
          if (rawPin) {
            const pinError = validateStrongPin(rawPin);
            if (pinError) {
              throw new BadRequestException(pinError);
            }
          }

          const hashedPassword = await bcrypt.hash(dto.password, 10);
          const hashedPin =
            rawPin && !existingUser.transaction_pin
              ? await bcrypt.hash(rawPin, 10)
              : existingUser.transaction_pin;

          const nextFirstName =
            existingUser.first_name ||
            dto.first_name ||
            pedxoMain.firstName ||
            cleanEmail.split("@")[0];
          const nextLastName =
            existingUser.last_name || dto.last_name || pedxoMain.lastName || "";

          await this.userRepo.update(existingUser.id, {
            password: hashedPassword,
            transaction_pin: hashedPin,
            first_name: nextFirstName,
            last_name: nextLastName,
            email_verified: true,
            otp_hash: null,
            otp_expires_at: null,
          });

          existingUser.first_name = nextFirstName;
          existingUser.last_name = nextLastName;
          await this.ensureUserWallets(existingUser);

          const userWithAccounts = await this.userRepo.findOne({
            where: { id: existingUser.id },
            relations: ["accounts"],
          });

          const token = await this.generateToken(userWithAccounts);

          return {
            message: "Pedxo.com account synced with Pedxo Wallet.",
            token,
            email_sent: true,
            otp_message: "Verified automatically via your Pedxo.com account.",
            user: {
              id: userWithAccounts.id,
              email: userWithAccounts.email,
              first_name: userWithAccounts.first_name,
              last_name: userWithAccounts.last_name,
              has_pin: !!userWithAccounts.transaction_pin,
              email_verified: true,
              is_restricted: !!userWithAccounts.is_restricted,
              restriction_reason: userWithAccounts.restriction_reason || null,
              created_at: userWithAccounts.created_at,
            },
            accounts: this.walletAccounts(userWithAccounts.accounts),
          };
        }

        throw new BadRequestException(
          "This email is already registered on Pedxo.com. Please Sign In with your Pedxo.com password, or use Forgot Password to set a wallet password."
        );
      }

      throw new BadRequestException("An account with this email already exists. Please sign in instead.");
    }

    const pwError = validateStrongPassword(dto.password, {
      email: dto.email,
      firstName: dto.first_name,
      lastName: dto.last_name,
    });
    if (pwError) {
      throw new BadRequestException(pwError);
    }

    const rawPin = dto.transaction_pin || dto.pin;
    if (rawPin) {
      const pinError = validateStrongPin(rawPin);
      if (pinError) {
        throw new BadRequestException(pinError);
      }
    }

    const hashedPassword = await bcrypt.hash(dto.password, 10);
    const hashedPin = rawPin
      ? await bcrypt.hash(rawPin, 10)
      : null;

    const user = this.userRepo.create({
      email: dto.email.toLowerCase().trim(),
      password: hashedPassword,
      transaction_pin: hashedPin,
      first_name: dto.first_name || dto.email.split("@")[0],
      last_name: dto.last_name || "",
    });

    const savedUser = await this.userRepo.save(user);

    // Automatically provision multi-currency wallets (NGN, USD, GBP, EUR)
    await this.ensureUserWallets(savedUser);

    const userWithAccounts = await this.userRepo.findOne({
      where: { id: savedUser.id },
      relations: ["accounts"],
    });

    const token = await this.generateToken(savedUser);

    // Generate and dispatch real OTP email via Resend
    const otpCode = Math.floor(100000 + Math.random() * 900000).toString();
    const otpHash = await bcrypt.hash(otpCode, 8);
    const expiresAt = Date.now() + 10 * 60 * 1000;
    await this.userRepo.update(savedUser.id, {
      otp_hash: otpHash,
      otp_expires_at: expiresAt,
      email_verified: false,
    });
    this.otpMap.set(savedUser.email.toLowerCase().trim(), {
      code: otpCode,
      expiresAt,
    });
    const mailResult = await this.mailService.sendOtpEmail(savedUser.email, otpCode, "verify");
    if (mailResult.sent) {
      this.otpLastSentMap.set(savedUser.email.toLowerCase().trim(), Date.now());
    }

    return {
      message: "Account created successfully.",
      token,
      email_sent: mailResult.sent,
      otp_message: mailResult.sent ? "Verification code sent to your email." : mailResult.reason,
      user: {
        id: userWithAccounts.id,
        email: userWithAccounts.email,
        first_name: userWithAccounts.first_name,
        last_name: userWithAccounts.last_name,
        has_pin: !!userWithAccounts.transaction_pin,
        email_verified: !!userWithAccounts.email_verified,
        is_restricted: !!userWithAccounts.is_restricted,
        restriction_reason: userWithAccounts.restriction_reason || null,
        created_at: userWithAccounts.created_at,
      },
      accounts: this.walletAccounts(userWithAccounts.accounts),
    };
  }

  async login(dto: SexyyoLoginDto) {
    const cleanEmail = dto.email.toLowerCase().trim();
    const now = Date.now();
    const attempt = this.loginAttemptsMap.get(cleanEmail);

    if (attempt && attempt.lockedUntil > now) {
      throw new UnauthorizedException(
        "Too many failed login attempts. Account temporarily locked for 5 minutes."
      );
    }

    let user = await this.userRepo.findOne({
      where: { email: cleanEmail },
      relations: ["accounts"],
    });

    let isPasswordValid =
      user && user.password
        ? await bcrypt.compare(dto.password, user.password)
        : false;

    if (!isPasswordValid) {
      const pedxoMain = await this.verifyWithPedxoMain(cleanEmail, dto.password);

      if (pedxoMain.status === "verified") {
        if (user?.is_restricted) {
          throw new ForbiddenException(
            user.restriction_reason ||
              "Your account has been restricted. Please contact support."
          );
        }

        const hashedPassword = await bcrypt.hash(dto.password, 10);
        if (!user) {
          user = await this.userRepo.save(
            this.userRepo.create({
              email: cleanEmail,
              password: hashedPassword,
              first_name: pedxoMain.firstName || cleanEmail.split("@")[0],
              last_name: pedxoMain.lastName || "",
              email_verified: true,
            })
          );
        } else {
          const nextFirstName =
            user.first_name || pedxoMain.firstName || cleanEmail.split("@")[0];
          const nextLastName = user.last_name || pedxoMain.lastName || "";
          await this.userRepo.update(user.id, {
            password: hashedPassword,
            email_verified: true,
            first_name: nextFirstName,
            last_name: nextLastName,
          });
          user.password = hashedPassword;
          user.email_verified = true;
          user.first_name = nextFirstName;
          user.last_name = nextLastName;
        }
        isPasswordValid = true;
      } else if (pedxoMain.status === "unverified") {
        throw new UnauthorizedException(
          "Please verify your Pedxo.com email address first (check your inbox for the OTP), then sign in again."
        );
      } else if (user && !user.password && pedxoMain.status === "unavailable") {
        throw new UnauthorizedException(
          "Could not reach Pedxo.com to verify your password right now. Please try again in a moment or use Forgot Password to set a wallet password."
        );
      }
    }

    if (!user || !user.password || !isPasswordValid) {
      const windowExpired = !attempt || now - attempt.windowStart > 15 * 60 * 1000;
      const nextCount = windowExpired ? 1 : attempt.count + 1;
      const windowStart = windowExpired ? now : attempt.windowStart;
      if (nextCount >= 5) {
        this.loginAttemptsMap.set(cleanEmail, {
          count: nextCount,
          lockedUntil: now + 5 * 60 * 1000,
          windowStart,
        });
        throw new UnauthorizedException(
          "Too many failed login attempts. Account temporarily locked for 5 minutes."
        );
      }
      this.loginAttemptsMap.set(cleanEmail, {
        count: nextCount,
        lockedUntil: 0,
        windowStart,
      });
      throw new UnauthorizedException("Invalid email or password.");
    }

    this.loginAttemptsMap.delete(cleanEmail);

    if (user.is_restricted) {
      throw new ForbiddenException(
        user.restriction_reason ||
          "Your account has been restricted. Please contact support."
      );
    }

    // Ensure all 4 currency wallets exist
    await this.ensureUserWallets(user);

    const freshUser = await this.userRepo.findOne({
      where: { id: user.id },
      relations: ["accounts"],
    });

    const token = await this.generateToken(freshUser);

    return {
      message: "Logged in successfully.",
      token,
      user: {
        id: freshUser.id,
        email: freshUser.email,
        first_name: freshUser.first_name,
        last_name: freshUser.last_name,
        has_pin: !!freshUser.transaction_pin,
        email_verified: !!freshUser.email_verified,
        is_restricted: !!freshUser.is_restricted,
        restriction_reason: freshUser.restriction_reason || null,
        created_at: freshUser.created_at,
      },
      accounts: this.walletAccounts(freshUser.accounts),
    };
  }

  async getMe(userId: number) {
    const user = await this.userRepo.findOne({
      where: { id: userId },
      relations: ["accounts"],
    });

    if (!user) throw new UnauthorizedException("User not found.");

    await this.ensureUserWallets(user);

    const refreshed = await this.userRepo.findOne({
      where: { id: userId },
      relations: ["accounts"],
    });

    return {
      user: {
        id: refreshed.id,
        email: refreshed.email,
        first_name: refreshed.first_name,
        last_name: refreshed.last_name,
        has_pin: !!refreshed.transaction_pin,
        email_verified: !!refreshed.email_verified,
        is_restricted: !!refreshed.is_restricted,
        restriction_reason: refreshed.restriction_reason || null,
        created_at: refreshed.created_at,
      },
      accounts: this.walletAccounts(refreshed.accounts),
    };
  }

  async setPin(userId: number, dto: SexyyoSetPinDto) {
    const pinError = validateStrongPin(dto.pin);
    if (pinError) {
      throw new BadRequestException(pinError);
    }
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) throw new UnauthorizedException("User not found.");
    const previousPin = user.transaction_pin;
    if (
      previousPin &&
      (!dto.current_pin || !(await this.verifyPin(userId, dto.current_pin)))
    ) {
      throw new BadRequestException(
        "Current transaction PIN is required and must be correct.",
      );
    }
    const hashedPin = await bcrypt.hash(dto.pin, 10);
    const result = await this.userRepo.update(
      { id: userId, transaction_pin: previousPin || IsNull() },
      { transaction_pin: hashedPin },
    );
    if (result.affected !== 1) {
      throw new ConflictException("Transaction PIN changed. Please try again.");
    }
    this.pinAttemptsMap.delete(userId);
    return { success: true, message: "Transaction PIN created successfully." };
  }

  async verifyPin(userId: number, pin: string): Promise<boolean> {
    const now = Date.now();
    const attempt = this.pinAttemptsMap.get(userId);
    if (attempt && attempt.lockedUntil > now) {
      throw new BadRequestException(
        "Too many incorrect PIN attempts. Please wait 5 minutes before trying again."
      );
    }

    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user || !user.transaction_pin) return false;
    const valid = await bcrypt.compare(pin, user.transaction_pin);

    if (!valid) {
      const nextCount = (attempt?.lockedUntil ? 0 : attempt?.count || 0) + 1;
      if (nextCount >= 5) {
        this.pinAttemptsMap.set(userId, {
          count: nextCount,
          lockedUntil: now + 5 * 60 * 1000,
        });
        throw new BadRequestException(
          "Too many incorrect PIN attempts. Please wait 5 minutes before trying again."
        );
      }
      this.pinAttemptsMap.set(userId, { count: nextCount, lockedUntil: 0 });
      return false;
    }

    this.pinAttemptsMap.delete(userId);
    return true;
  }

  private async generateToken(user: User): Promise<string> {
    const payload = { sub: user.id, email: user.email };
    return this.jwtService.signAsync(payload);
  }

  private walletAccounts(accounts: Account[]) {
    return accounts.filter((account) => account.type === AccountTypes.SAVING && WALLET_CURRENCIES.some((currency) => currency === account.currency));
  }

  private async ensureUserWallets(user: User): Promise<void> {
    const currencies = [
      Currency.NGN,
      Currency.USD,
      Currency.GBP,
      Currency.EUR,
      Currency.USDT,
      Currency.USDC,
    ];

    const existingAccounts = await this.accountRepo.find({
      where: { user_id: user.id, type: AccountTypes.SAVING },
    });

    const existingCurrencies = new Set(existingAccounts.map((acc) => acc.currency));

    for (const currency of currencies) {
      if (!existingCurrencies.has(currency)) {
        const nextAccNum = await this.generateNextAccountNumber();
        const accountName = `${user.first_name || "User"} ${user.last_name || ""}`.trim() || user.email;

        const newAccount = this.accountRepo.create({
          user_id: user.id,
          account_name: accountName,
          account_number: nextAccNum,
          currency: currency,
          type: AccountTypes.SAVING,
          balance: 0.0,
        });

        await this.accountRepo.save(newAccount);
      }
    }
  }

  private async generateNextAccountNumber(): Promise<string> {
    const [latestSaving] = await this.accountRepo.find({
      select: { account_number: true },
      where: { type: AccountTypes.SAVING },
      order: { id: "DESC" },
      take: 1,
    });

    const baseStart = 1000000000;
    const latestNum = latestSaving?.account_number
      ? parseInt(latestSaving.account_number, 10)
      : baseStart;

    const nextNum = isNaN(latestNum) ? baseStart + 1 : latestNum + 1;
    return nextNum.toString();
  }

  async sendOtp(email: string) {
    if (!email || !email.trim()) {
      throw new BadRequestException("Email is required.");
    }
    const cleanEmail = email.toLowerCase().trim();
    const lastSent = this.otpLastSentMap.get(cleanEmail);
    if (lastSent && Date.now() - lastSent < 30_000) {
      return {
        success: true,
        email_sent: true,
        message:
          "A verification code was just sent. Please check your inbox or wait 30 seconds before resending.",
      };
    }

    const otpCode = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = Date.now() + 10 * 60 * 1000;

    const user = await this.userRepo.findOne({ where: { email: cleanEmail } });
    if (user?.is_restricted) {
      throw new ForbiddenException(
        user.restriction_reason ||
          "Your account has been restricted. Please contact support."
      );
    }
    if (user) {
      const otpHash = await bcrypt.hash(otpCode, 8);
      await this.userRepo.update(user.id, {
        otp_hash: otpHash,
        otp_expires_at: expiresAt,
      });
    }

    this.otpMap.set(cleanEmail, {
      code: otpCode,
      expiresAt,
    });

    const mailResult = await this.mailService.sendOtpEmail(cleanEmail, otpCode, "verify");
    if (mailResult.sent) {
      this.otpLastSentMap.set(cleanEmail, Date.now());
    }
    return {
      success: mailResult.sent,
      email_sent: mailResult.sent,
      message: mailResult.sent
        ? "Verification code sent to your email."
        : mailResult.reason || "Could not send verification email.",
    };
  }

  async verifyOtp(email: string, otp: string) {
    const cleanEmail = email.toLowerCase().trim();
    const cleanOtp = otp.trim();
    const user = await this.userRepo.findOne({ where: { email: cleanEmail } });
    if (user?.is_restricted) {
      throw new ForbiddenException(
        user.restriction_reason ||
          "Your account has been restricted. Please contact support."
      );
    }

    if (user && user.otp_hash) {
      if (!user.otp_expires_at || Date.now() > Number(user.otp_expires_at)) {
        await this.userRepo.update(user.id, { otp_hash: null, otp_expires_at: null });
        this.otpMap.delete(cleanEmail);
        throw new BadRequestException("Verification code has expired. Please request a new one.");
      }
      const matches = await bcrypt.compare(cleanOtp, user.otp_hash);
      if (!matches) {
        throw new BadRequestException("Invalid verification code.");
      }
      await this.userRepo.update(user.id, {
        email_verified: true,
        otp_hash: null,
        otp_expires_at: null,
      });
      this.otpMap.delete(cleanEmail);
      return { success: true, message: "Email successfully verified." };
    }

    const entry = this.otpMap.get(cleanEmail);
    if (entry) {
      if (Date.now() > entry.expiresAt) {
        this.otpMap.delete(cleanEmail);
        throw new BadRequestException("Verification code has expired.");
      }
      if (entry.code !== cleanOtp) {
        throw new BadRequestException("Invalid verification code.");
      }
      this.otpMap.delete(cleanEmail);
      if (user) {
        await this.userRepo.update(user.id, { email_verified: true });
      }
      return { success: true, message: "Email successfully verified." };
    }

    throw new BadRequestException("No active verification code found. Please request a new code.");
  }

  async forgotPassword(email: string) {
    const cleanEmail = email.toLowerCase().trim();
    const user = await this.userRepo.findOne({ where: { email: cleanEmail } });
    if (user?.is_restricted) {
      throw new ForbiddenException(
        user.restriction_reason ||
          "Your account has been restricted. Please contact support."
      );
    }
    if (!user) {
      return {
        success: true,
        email_sent: true,
        message: "If an account exists with that email, a reset code has been sent.",
      };
    }

    const otpCode = Math.floor(100000 + Math.random() * 900000).toString();
    const otpHash = await bcrypt.hash(otpCode, 8);
    const expiresAt = Date.now() + 10 * 60 * 1000;

    await this.userRepo.update(user.id, {
      otp_hash: otpHash,
      otp_expires_at: expiresAt,
    });

    const mailResult = await this.mailService.sendOtpEmail(cleanEmail, otpCode, "reset");
    return {
      success: true,
      email_sent: mailResult.sent,
      message: mailResult.sent
        ? "Password reset code sent to your email."
        : mailResult.reason || "Could not send password reset email.",
    };
  }

  async resetPassword(email: string, otp: string, newPassword: string) {
    const cleanEmail = email.toLowerCase().trim();
    const cleanOtp = otp.trim();
    const user = await this.userRepo.findOne({ where: { email: cleanEmail } });
    if (user?.is_restricted) {
      throw new ForbiddenException(
        user.restriction_reason ||
          "Your account has been restricted. Please contact support."
      );
    }

    if (!user || !user.otp_hash) {
      throw new BadRequestException("Invalid or expired reset code.");
    }

    if (!user.otp_expires_at || Date.now() > Number(user.otp_expires_at)) {
      await this.userRepo.update(user.id, { otp_hash: null, otp_expires_at: null });
      throw new BadRequestException("Reset code has expired. Please request a new one.");
    }

    const matches = await bcrypt.compare(cleanOtp, user.otp_hash);
    if (!matches) {
      throw new BadRequestException("Invalid verification code.");
    }

    const pwError = validateStrongPassword(newPassword, {
      email: cleanEmail,
      firstName: user.first_name,
      lastName: user.last_name,
    });
    if (pwError) {
      throw new BadRequestException(pwError);
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    await this.userRepo.update(user.id, {
      password: hashedPassword,
      otp_hash: null,
      otp_expires_at: null,
    });

    return { success: true, message: "Password updated successfully." };
  }
}
