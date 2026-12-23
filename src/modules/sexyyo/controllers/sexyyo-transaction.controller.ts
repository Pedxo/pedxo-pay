import {
  Body,
  Controller,
  Delete,
  Get,
  GoneException,
  HttpCode,
  HttpStatus,
  Optional,
  Param,
  ParseIntPipe,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";
import { SexyyoTransactionService } from "../services/sexyyo-transaction.service";
import { warmHangautServer } from "../utils/hangaut-warmup";
import { NigerianBanksService } from "../services/nigerian-banks.service";
import {
  CreateBeneficiaryDto,
  CreateFxQuoteDto,
  ExecuteFxConversionDto,
  SexyyoDepositDto,
  SexyyoTransferDto,
  SexyyoWithdrawDto,
} from "../dto/sexyyo-transaction.dto";
import { SexyyoJwtGuard } from "../guards/sexyyo-jwt.guard";
import { AdminApiKeyGuard } from "../guards/admin-api-key.guard";
import { CurrentUser } from "../guards/current-user.decorator";
import { User } from "src/modules/account/entities/user.entity";
import { Currency } from "src/modules/account/dto/account.dto";

@Controller("sexyyo/transaction")
export class SexyyoTransactionController {
  constructor(
    private readonly transactionService: SexyyoTransactionService,
    @Optional() private readonly nigerianBanksService?: NigerianBanksService
  ) {}

  @Get("warmup")
  async warmup() {
    warmHangautServer();
    return this.transactionService.warmup();
  }

  @Get("banks/ng")
  @UseGuards(SexyyoJwtGuard)
  async getNigerianBanks() {
    return {
      banks: this.nigerianBanksService
        ? await this.nigerianBanksService.listNigerianBanks()
        : [],
    };
  }

  @Get("banks/ng/resolve")
  @UseGuards(SexyyoJwtGuard)
  async resolveNigerianBankAccount(
    @Query("account_number") accountNumber: string,
    @Query("bank_code") bankCode: string
  ) {
    if (!this.nigerianBanksService) {
      return {
        resolved: false,
        requires_manual_name: true,
        account_number: accountNumber,
        bank_code: bankCode,
      };
    }
    return this.nigerianBanksService.resolveAccount(accountNumber, bankCode);
  }

  @Post("checkout")
  checkout() {
    throw new GoneException("Use a merchant-created checkout session.");
  }

  @Post("transfer")
  @UseGuards(SexyyoJwtGuard)
  @HttpCode(HttpStatus.OK)
  async transfer(
    @CurrentUser() user: User,
    @Body() dto: SexyyoTransferDto
  ) {
    return this.transactionService.transfer(user.id, dto);
  }

  @Post("withdraw")
  @UseGuards(SexyyoJwtGuard)
  @HttpCode(HttpStatus.OK)
  async withdraw(
    @CurrentUser() user: User,
    @Body() dto: SexyyoWithdrawDto
  ) {
    return this.transactionService.withdraw(user.id, dto);
  }

  @Get("lookup-recipient")
  @UseGuards(SexyyoJwtGuard)
  async lookupRecipient(
    @Query("query") query: string,
    @Query("currency") currency: Currency
  ) {
    return this.transactionService.lookupRecipient(query, currency);
  }

  @Get("beneficiaries")
  @UseGuards(SexyyoJwtGuard)
  async listBeneficiaries(
    @CurrentUser() user: User,
    @Query("currency") currency?: Currency
  ) {
    return this.transactionService.listBeneficiaries(user.id, currency);
  }

  @Post("beneficiaries")
  @UseGuards(SexyyoJwtGuard)
  async saveBeneficiary(
    @CurrentUser() user: User,
    @Body() dto: CreateBeneficiaryDto
  ) {
    return this.transactionService.saveBeneficiary(user.id, dto);
  }

  @Delete("beneficiaries/:id")
  @UseGuards(SexyyoJwtGuard)
  async deleteBeneficiary(
    @CurrentUser() user: User,
    @Param("id", ParseIntPipe) id: number
  ) {
    return this.transactionService.deleteBeneficiary(user.id, id);
  }

  @Get("history")
  @UseGuards(SexyyoJwtGuard)
  async getHistory(
    @CurrentUser() user: User,
    @Query("limit") limit?: number,
    @Query("offset") offset?: number
  ) {
    return this.transactionService.getUserTransactionHistory(
      user.id,
      limit ? Number(limit) : 20,
      offset ? Number(offset) : 0
    );
  }

  @Post("deposit-topup")
  @UseGuards(AdminApiKeyGuard)
  @HttpCode(HttpStatus.OK)
  async depositTopUp(@Body() dto: SexyyoDepositDto) {
    // Protected admin/operator endpoint to credit user wallets
    return this.transactionService.depositTopUp(dto);
  }

  @Get("fx/rates")
  @UseGuards(SexyyoJwtGuard)
  async getFxRates() {
    return this.transactionService.getFxRates();
  }

  @Post("fx/quote")
  @UseGuards(SexyyoJwtGuard)
  @HttpCode(HttpStatus.OK)
  async createFxQuote(
    @CurrentUser() user: User,
    @Body() dto: CreateFxQuoteDto
  ) {
    return this.transactionService.createFxQuote(user.id, dto);
  }

  @Post("fx/convert")
  @UseGuards(SexyyoJwtGuard)
  @HttpCode(HttpStatus.OK)
  async executeFxConversion(
    @CurrentUser() user: User,
    @Body() dto: ExecuteFxConversionDto
  ) {
    return this.transactionService.executeFxConversion(user.id, dto);
  }
}
