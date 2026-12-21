import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from "@nestjs/common";
import { User } from "src/modules/account/entities/user.entity";
import {
  RegisterMerchantDto,
  RotateMerchantKeysDto,
  UpdateMerchantDto,
} from "../dto/sexyyo-developer.dto";
import { CurrentUser } from "../guards/current-user.decorator";
import { SexyyoJwtGuard } from "../guards/sexyyo-jwt.guard";
import { SexyyoDeveloperService } from "../services/sexyyo-developer.service";

@Controller("sexyyo/developers")
@UseGuards(SexyyoJwtGuard)
export class SexyyoDeveloperController {
  constructor(private readonly developerService: SexyyoDeveloperService) {}

  @Get("merchants")
  listMerchants(@CurrentUser() user: User) {
    return this.developerService.listMerchants(user.id);
  }

  @Post("merchants")
  registerMerchant(
    @CurrentUser() user: User,
    @Body() dto: RegisterMerchantDto,
  ) {
    return this.developerService.registerMerchant(user.id, dto);
  }

  @Patch("merchants/:slug")
  updateMerchant(
    @CurrentUser() user: User,
    @Param("slug") slug: string,
    @Body() dto: UpdateMerchantDto,
  ) {
    return this.developerService.updateMerchant(user.id, slug, dto);
  }

  @Post("merchants/:slug/rotate-keys")
  @HttpCode(200)
  rotateKeys(
    @CurrentUser() user: User,
    @Param("slug") slug: string,
    @Body() dto: RotateMerchantKeysDto,
  ) {
    return this.developerService.rotateKeys(user.id, slug, dto);
  }

  @Get("merchants/:slug/sessions")
  listSessions(@CurrentUser() user: User, @Param("slug") slug: string) {
    return this.developerService.listSessions(user.id, slug);
  }

  @Post("merchants/:slug/sessions/:sessionId/refund")
  @HttpCode(200)
  refundSession(
    @CurrentUser() user: User,
    @Param("slug") slug: string,
    @Param("sessionId", ParseUUIDPipe) sessionId: string,
  ) {
    return this.developerService.refundSession(user.id, slug, sessionId);
  }

  @Get("merchants/:slug/webhooks")
  listWebhooks(@CurrentUser() user: User, @Param("slug") slug: string) {
    return this.developerService.listWebhooks(user.id, slug);
  }
}
