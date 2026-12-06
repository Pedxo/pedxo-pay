import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import { AdminUser } from "../entities/admin-user.entity";

@Injectable()
export class AdminJwtGuard implements CanActivate {
  constructor(
    private jwtService: JwtService,
    @InjectRepository(AdminUser) private adminRepo: Repository<AdminUser>
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const authHeader = request.headers["authorization"];

    if (!authHeader) {
      throw new UnauthorizedException("Admin authorization header is required.");
    }

    const [type, token] = authHeader.split(" ");
    if (type !== "Bearer" || !token) {
      throw new UnauthorizedException("Invalid token format. Must be Bearer <token>.");
    }

    const secret = process.env.ADMIN_JWT_SECRET;
    if (!secret) {
      throw new UnauthorizedException("Server ADMIN_JWT_SECRET configuration is missing.");
    }

    try {
      const payload = await this.jwtService.verifyAsync(token, { secret });
      if (payload?.type !== "admin" || !payload?.sub) {
        throw new UnauthorizedException("Invalid admin token.");
      }

      const admin = await this.adminRepo.findOne({ where: { id: payload.sub } });
      if (!admin) {
        throw new UnauthorizedException("Admin account no longer exists.");
      }
      if (!admin.is_active) {
        throw new ForbiddenException("This admin account has been deactivated.");
      }

      request.admin = admin;
      return true;
    } catch (err) {
      if (err instanceof ForbiddenException) {
        throw err;
      }
      throw new UnauthorizedException("Admin session expired or invalid token.");
    }
  }
}
