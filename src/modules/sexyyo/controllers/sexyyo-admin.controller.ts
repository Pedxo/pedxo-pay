import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { SexyyoAdminService } from "../services/sexyyo-admin.service";
import { AdminJwtGuard } from "../guards/admin-jwt.guard";
import { AdminApiKeyGuard } from "../guards/admin-api-key.guard";
import {
  AdminBootstrapDto,
  AdminDirectRefundDto,
  AdminLoginDto,
  AdminRefundTransactionDto,
  AdminTopUpDto,
  RestrictTargetDto,
} from "../dto/sexyyo-admin.dto";

@Controller("sexyyo/admin")
export class SexyyoAdminController {
  constructor(private readonly adminService: SexyyoAdminService) {}

  @Post("auth/login")
  async login(@Body() dto: AdminLoginDto) {
    return this.adminService.login(dto);
  }

  @Post("auth/bootstrap")
  @UseGuards(AdminApiKeyGuard)
  async bootstrap(@Body() dto: AdminBootstrapDto) {
    return this.adminService.bootstrap(dto);
  }

  @Get("auth/me")
  @UseGuards(AdminJwtGuard)
  async getMe(@Req() req: any) {
    return {
      admin: this.adminService.sanitizeAdmin(req.admin),
    };
  }

  @Get("users")
  @UseGuards(AdminJwtGuard)
  async listUsers(
    @Query("search") search?: string,
    @Query("limit") limit = "50",
    @Query("offset") offset = "0"
  ) {
    return this.adminService.listUsers(
      search || "",
      parseInt(limit, 10) || 50,
      parseInt(offset, 10) || 0
    );
  }

  @Patch("users/:id/restrict")
  @UseGuards(AdminJwtGuard)
  async restrictUser(
    @Param("id", ParseIntPipe) id: number,
    @Body() dto: RestrictTargetDto
  ) {
    return this.adminService.restrictUser(id, dto);
  }

  @Patch("wallets/:id/restrict")
  @UseGuards(AdminJwtGuard)
  async restrictWallet(
    @Param("id", ParseIntPipe) id: number,
    @Body() dto: RestrictTargetDto
  ) {
    return this.adminService.restrictWallet(id, dto);
  }

  @Post("wallets/topup")
  @UseGuards(AdminJwtGuard)
  async topUpWallet(@Body() dto: AdminTopUpDto) {
    return this.adminService.topUpWallet(dto);
  }

  @Get("transactions")
  @UseGuards(AdminJwtGuard)
  async listTransactions(
    @Query("limit") limit = "50",
    @Query("offset") offset = "0"
  ) {
    return this.adminService.listTransactions(
      parseInt(limit, 10) || 50,
      parseInt(offset, 10) || 0
    );
  }

  @Post("transactions/:id/refund")
  @UseGuards(AdminJwtGuard)
  async refundTransaction(
    @Req() req: any,
    @Param("id", ParseIntPipe) id: number,
    @Body() dto: AdminRefundTransactionDto
  ) {
    return this.adminService.refundTransaction(req.admin.id, id, dto);
  }

  @Post("refunds")
  @UseGuards(AdminJwtGuard)
  async directRefund(@Req() req: any, @Body() dto: AdminDirectRefundDto) {
    return this.adminService.directRefund(req.admin.id, dto);
  }
}
