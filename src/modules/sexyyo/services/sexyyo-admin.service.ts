import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  UnauthorizedException,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { JwtService } from "@nestjs/jwt";
import { Like, Repository } from "typeorm";
import * as bcrypt from "bcrypt";
import { AdminUser } from "../entities/admin-user.entity";
import { User } from "src/modules/account/entities/user.entity";
import { Account } from "src/modules/account/entities/account.entity";
import { Transactions } from "src/modules/transactions/entities/transaction.entity";
import { AccountTypes } from "src/modules/account/dto/account.dto";
import {
  AdminBootstrapDto,
  AdminLoginDto,
  AdminTopUpDto,
  RestrictTargetDto,
} from "../dto/sexyyo-admin.dto";
import { SexyyoTransactionService } from "./sexyyo-transaction.service";
import { validateStrongPassword } from "../utils/credential-policy";

@Injectable()
export class SexyyoAdminService implements OnModuleInit {
  private readonly logger = new Logger(SexyyoAdminService.name);
  private loginAttemptsMap = new Map<
    string,
    { count: number; lockedUntil: number; windowStart: number }
  >();

  constructor(
    @InjectRepository(AdminUser) private adminRepo: Repository<AdminUser>,
    @InjectRepository(User) private userRepo: Repository<User>,
    @InjectRepository(Account) private accountRepo: Repository<Account>,
    @InjectRepository(Transactions) private trxRepo: Repository<Transactions>,
    private jwtService: JwtService,
    private transactionService: SexyyoTransactionService
  ) {}

  async onModuleInit() {
    await this.ensureSeedAdmin();
  }

  private async ensureSeedAdmin() {
    const seedEmail = process.env.ADMIN_SEED_EMAIL?.toLowerCase().trim();
    const seedPassword = process.env.ADMIN_SEED_PASSWORD?.trim();
    if (!seedEmail || !seedPassword) {
      return;
    }

    try {
      const existing = await this.adminRepo.findOne({ where: { email: seedEmail } });
      if (!existing) {
        const password_hash = await bcrypt.hash(seedPassword, 12);
        const admin = this.adminRepo.create({
          email: seedEmail,
          password_hash,
          full_name: process.env.ADMIN_SEED_NAME?.trim() || "Super Admin",
          role: "super_admin",
          is_active: true,
        });
        await this.adminRepo.save(admin);
        this.logger.log(`Seeded initial admin user: ${seedEmail}`);
      } else {
        const matches = await bcrypt.compare(seedPassword, existing.password_hash);
        if (!matches || !existing.is_active) {
          const password_hash = await bcrypt.hash(seedPassword, 12);
          await this.adminRepo.update(existing.id, {
            password_hash,
            is_active: true,
          });
          this.logger.log(`Synchronized seeded admin credentials: ${seedEmail}`);
        }
      }
    } catch (err) {
      this.logger.warn(`Admin auto-seed skipped: ${err?.message || err}`);
    }
  }

  async bootstrap(dto: AdminBootstrapDto) {
    const count = await this.adminRepo.count();
    if (count > 0) {
      throw new ForbiddenException(
        "Admin account already exists. Bootstrap is disabled once an admin is created."
      );
    }

    const pwError = validateStrongPassword(dto.password, { email: dto.email });
    if (pwError) {
      throw new BadRequestException(pwError);
    }

    const cleanEmail = dto.email.toLowerCase().trim();
    const password_hash = await bcrypt.hash(dto.password, 12);
    const admin = await this.adminRepo.save(
      this.adminRepo.create({
        email: cleanEmail,
        password_hash,
        full_name: dto.full_name?.trim() || "Super Admin",
        role: "super_admin",
        is_active: true,
      })
    );

    return {
      success: true,
      admin: this.sanitizeAdmin(admin),
    };
  }

  async login(dto: AdminLoginDto) {
    const cleanEmail = dto.email.toLowerCase().trim();
    const now = Date.now();
    const attempt = this.loginAttemptsMap.get(cleanEmail);

    if (attempt && attempt.lockedUntil > now) {
      throw new UnauthorizedException(
        "Too many failed admin login attempts. Temporarily locked for 5 minutes."
      );
    }

    const secret = process.env.ADMIN_JWT_SECRET?.trim();
    if (!secret) {
      throw new UnauthorizedException("Server ADMIN_JWT_SECRET configuration is missing.");
    }

    const seedEmail = process.env.ADMIN_SEED_EMAIL?.toLowerCase().trim();
    if (seedEmail && cleanEmail === seedEmail) {
      await this.ensureSeedAdmin();
    }

    const admin = await this.adminRepo.findOne({ where: { email: cleanEmail } });
    const valid = admin ? await bcrypt.compare(dto.password, admin.password_hash) : false;

    if (!admin || !valid) {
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
          "Too many failed admin login attempts. Temporarily locked for 5 minutes."
        );
      }
      this.loginAttemptsMap.set(cleanEmail, { count: nextCount, lockedUntil: 0, windowStart });
      throw new UnauthorizedException("Invalid admin email or password.");
    }

    if (!admin.is_active) {
      throw new ForbiddenException("This admin account has been deactivated.");
    }

    this.loginAttemptsMap.delete(cleanEmail);
    await this.adminRepo.update(admin.id, { last_login_at: new Date() });

    const token = await this.jwtService.signAsync(
      {
        sub: admin.id,
        email: admin.email,
        role: admin.role,
        type: "admin",
      },
      { secret, expiresIn: "12h" }
    );

    return {
      message: "Admin authenticated.",
      token,
      admin: this.sanitizeAdmin(admin),
    };
  }

  sanitizeAdmin(admin: AdminUser) {
    return {
      id: admin.id,
      email: admin.email,
      full_name: admin.full_name,
      role: admin.role,
      is_active: admin.is_active,
      last_login_at: admin.last_login_at,
      created_at: admin.created_at,
    };
  }

  async listUsers(search = "", limit = 50, offset = 0) {
    const trimmed = search.trim();
    const where = trimmed
      ? [
          { email: Like(`%${trimmed}%`) },
          { first_name: Like(`%${trimmed}%`) },
          { last_name: Like(`%${trimmed}%`) },
        ]
      : undefined;

    const [users, total] = await this.userRepo.findAndCount({
      where,
      relations: ["accounts"],
      order: { id: "DESC" },
      take: Math.min(limit, 100),
      skip: Math.max(offset, 0),
    });

    return {
      total,
      items: users.map((u) => ({
        id: u.id,
        email: u.email,
        first_name: u.first_name,
        last_name: u.last_name,
        email_verified: !!u.email_verified,
        is_restricted: !!u.is_restricted,
        restriction_reason: u.restriction_reason || null,
        created_at: u.created_at,
        accounts: (u.accounts || [])
          .filter((a) => a.type === AccountTypes.SAVING)
          .map((a) => ({
            id: a.id,
            account_number: a.account_number,
            currency: a.currency,
            balance: parseFloat(a.balance?.toString() || "0"),
            is_restricted: !!a.is_restricted,
            restriction_reason: a.restriction_reason || null,
          })),
      })),
    };
  }

  async restrictUser(userId: number, dto: RestrictTargetDto) {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException("User not found.");
    }

    const reason = dto.is_restricted
      ? dto.reason?.trim() || "Restricted by administrator."
      : null;

    await this.userRepo.update(user.id, {
      is_restricted: dto.is_restricted,
      restriction_reason: reason,
    });

    return {
      success: true,
      user_id: user.id,
      email: user.email,
      is_restricted: dto.is_restricted,
      restriction_reason: reason,
    };
  }

  async restrictWallet(accountId: number, dto: RestrictTargetDto) {
    const account = await this.accountRepo.findOne({ where: { id: accountId } });
    if (!account) {
      throw new NotFoundException("Wallet account not found.");
    }

    const reason = dto.is_restricted
      ? dto.reason?.trim() || `${account.currency} wallet restricted by administrator.`
      : null;

    await this.accountRepo.update(account.id, {
      is_restricted: dto.is_restricted,
      restriction_reason: reason,
    });

    return {
      success: true,
      account_id: account.id,
      account_number: account.account_number,
      currency: account.currency,
      is_restricted: dto.is_restricted,
      restriction_reason: reason,
    };
  }

  async topUpWallet(dto: AdminTopUpDto) {
    return this.transactionService.depositTopUp({
      account_number: dto.account_number,
      currency: dto.currency,
      amount: dto.amount,
      narration: dto.narration,
    });
  }

  async listTransactions(limit = 50, offset = 0) {
    const [items, total] = await this.trxRepo.findAndCount({
      order: { created_at: "DESC", id: "DESC" },
      take: Math.min(limit, 100),
      skip: Math.max(offset, 0),
    });

    return {
      total,
      items: items.map((t) => ({
        id: t.id,
        account_number: t.account_number,
        type: t.type,
        status: t.status,
        amount: parseFloat(t.amount?.toString() || "0"),
        closing_balance: parseFloat(t.closing_balance?.toString() || "0"),
        payment_ref: t.payment_ref,
        initiator_name: t.initiator_name,
        recipient_name: t.recipient_name,
        narration: t.narration,
        created_at: t.created_at,
      })),
    };
  }
}
