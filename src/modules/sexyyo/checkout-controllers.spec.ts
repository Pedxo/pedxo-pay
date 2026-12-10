import { createHash } from "node:crypto";
import {
  Controller,
  Get,
  INestApplication,
  ValidationPipe,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { JwtService } from "@nestjs/jwt";
import { Test } from "@nestjs/testing";
import { getRepositoryToken } from "@nestjs/typeorm";
import * as request from "supertest";
import { DataSource } from "typeorm";
import { ApiKeyGuard } from "../../config/api-key.guard";
import { Currency } from "../account/dto/account.dto";
import { User } from "../account/entities/user.entity";
import { Merchant } from "./checkout.entities";
import { SexyyoTransactionController } from "./controllers/sexyyo-transaction.controller";
import { SexyyoJwtGuard } from "./guards/sexyyo-jwt.guard";
import {
  MerchantCheckoutController,
  MerchantKeyGuard,
  PayerCheckoutController,
} from "./merchant-checkout.controller";
import { MerchantCheckoutService } from "./merchant-checkout.service";
import { SexyyoTransactionService } from "./services/sexyyo-transaction.service";

@Controller("account")
class LegacyAccountProbeController {
  @Get("probe")
  probe() {
    return { legacy: "account" };
  }
}

@Controller("transaction")
class LegacyTransactionProbeController {
  @Get("probe")
  probe() {
    return { legacy: "transaction" };
  }
}

describe("checkout controllers & legacy isolation (supertest)", () => {
  const originalEnv = { ...process.env };
  const merchantKey = "M".repeat(43);
  const merchantKeyHash = createHash("sha256")
    .update(merchantKey)
    .digest("hex");
  const sessionId = "c041acb1-f55d-4653-8ae4-cdfd49a4b00a";

  let app: INestApplication;
  let jwtService: JwtService;
  let merchantMock: Merchant;
  let checkoutMock: jest.Mocked<
    Pick<
      MerchantCheckoutService,
      "create" | "get" | "cancel" | "refund" | "getForPayer" | "pay" | "cancelByPayer"
    >
  >;
  let userRepoMock: { findOne: jest.Mock };
  let merchantRepoMock: { findOneBy: jest.Mock };

  beforeAll(async () => {
    process.env.JWT_SECRET = "test-jwt-secret-m1";
    process.env.PEDXO_PAY_SECRET_KEY = "test-legacy-api-key";
    process.env.APP_ENV = "development";

    jwtService = new JwtService({ secret: process.env.JWT_SECRET });
    merchantMock = Object.assign(new Merchant(), {
      slug: "hangaut",
      name: "Hangaut",
      owner_id: 2,
      api_key_hash: merchantKeyHash,
      webhook_url: "http://localhost:3400/bookings/pedxo/webhook",
      webhook_secret: "whsec_local",
      return_origins: ["http://localhost:5173"],
    });

    checkoutMock = {
      create: jest.fn(),
      get: jest.fn(),
      cancel: jest.fn(),
      refund: jest.fn(),
      getForPayer: jest.fn(),
      pay: jest.fn(),
      cancelByPayer: jest.fn(),
    };

    userRepoMock = {
      findOne: jest.fn(),
    };

    merchantRepoMock = {
      findOneBy: jest.fn(async (where: { api_key_hash: string }) =>
        where.api_key_hash === merchantKeyHash ? merchantMock : null,
      ),
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [
        MerchantCheckoutController,
        PayerCheckoutController,
        SexyyoTransactionController,
        LegacyAccountProbeController,
        LegacyTransactionProbeController,
      ],
      providers: [
        MerchantKeyGuard,
        SexyyoJwtGuard,
        { provide: JwtService, useValue: jwtService },
        { provide: getRepositoryToken(User), useValue: userRepoMock },
        {
          provide: DataSource,
          useValue: { getRepository: () => merchantRepoMock },
        },
        { provide: MerchantCheckoutService, useValue: checkoutMock },
        { provide: SexyyoTransactionService, useValue: {} },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ transform: true, whitelist: true }),
    );
    app.useGlobalGuards(new ApiKeyGuard(app.get(Reflector)));
    await app.init();
  });

  afterEach(() => {
    jest.clearAllMocks();
    merchantRepoMock.findOneBy.mockImplementation(
      async (where: { api_key_hash: string }) =>
        where.api_key_hash === merchantKeyHash ? merchantMock : null,
    );
  });

  afterAll(async () => {
    await app.close();
    process.env = { ...originalEnv };
  });

  describe("MerchantCheckoutController", () => {
    test("enforces MerchantKeyGuard on create/get/cancel/refund", async () => {
      const validBody = {
        merchant_order_id: "order-101",
        usd_amount_minor: 2500,
        description: "Hangaut VIP",
        items: [{ name: "VIP Ticket", quantity: 1 }],
        expires_at: new Date(Date.now() + 600_000).toISOString(),
        success_url: "http://localhost:5173/pay/return?result=success",
        cancel_url: "http://localhost:5173/pay/return?result=cancelled",
      };

      await request(app.getHttpServer())
        .post("/sexyyo/merchant/checkout-sessions")
        .send(validBody)
        .expect(401);

      await request(app.getHttpServer())
        .post("/sexyyo/merchant/checkout-sessions")
        .set("X-Pedxo-Merchant-Key", "bad-key")
        .send(validBody)
        .expect(401);

      checkoutMock.create.mockResolvedValue({
        id: sessionId,
        status: "pending",
        checkout_url: `http://localhost:5174/checkout?session=${sessionId}`,
      } as never);

      const created = await request(app.getHttpServer())
        .post("/sexyyo/merchant/checkout-sessions")
        .set("X-Pedxo-Merchant-Key", merchantKey)
        .send(validBody)
        .expect(201);
      expect(created.body.id).toBe(sessionId);
      expect(checkoutMock.create).toHaveBeenCalledWith(
        merchantMock,
        expect.objectContaining({ merchant_order_id: "order-101" }),
      );

      checkoutMock.get.mockResolvedValue({ id: sessionId, status: "pending" } as never);
      await request(app.getHttpServer())
        .get(`/sexyyo/merchant/checkout-sessions/${sessionId}`)
        .set("X-Pedxo-Merchant-Key", merchantKey)
        .expect(200);

      checkoutMock.cancel.mockResolvedValue({ id: sessionId, status: "cancelled" } as never);
      await request(app.getHttpServer())
        .post(`/sexyyo/merchant/checkout-sessions/${sessionId}/cancel`)
        .set("X-Pedxo-Merchant-Key", merchantKey)
        .expect(200);

      checkoutMock.refund.mockResolvedValue({ id: sessionId, status: "refunded" } as never);
      await request(app.getHttpServer())
        .post(`/sexyyo/merchant/checkout-sessions/${sessionId}/refund`)
        .set("X-Pedxo-Merchant-Key", merchantKey)
        .expect(200);
    });

    test("validates CreateCheckoutDto fields and ParseUUIDPipe", async () => {
      await request(app.getHttpServer())
        .post("/sexyyo/merchant/checkout-sessions")
        .set("X-Pedxo-Merchant-Key", merchantKey)
        .send({
          merchant_order_id: "bad order id!",
          usd_amount_minor: 0,
          description: "",
          items: [],
          expires_at: "not-a-date",
          success_url: "",
          cancel_url: "",
        })
        .expect(400);

      await request(app.getHttpServer())
        .get("/sexyyo/merchant/checkout-sessions/not-a-uuid")
        .set("X-Pedxo-Merchant-Key", merchantKey)
        .expect(400);
    });
  });

  describe("PayerCheckoutController", () => {
    test("enforces SexyyoJwtGuard (401 missing/admin JWT, 403 restricted user) and executes get/pay/cancel", async () => {
      await request(app.getHttpServer())
        .get(`/sexyyo/checkout/sessions/${sessionId}`)
        .expect(401);

      const adminToken = await jwtService.signAsync({ sub: 1, type: "admin" });
      await request(app.getHttpServer())
        .get(`/sexyyo/checkout/sessions/${sessionId}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(401);

      const userToken = await jwtService.signAsync({
        sub: 1,
        email: "payer@local.pedxo.test",
      });

      userRepoMock.findOne.mockResolvedValueOnce({
        id: 1,
        is_restricted: true,
        restriction_reason: "User restricted",
      });
      await request(app.getHttpServer())
        .post(`/sexyyo/checkout/sessions/${sessionId}/cancel`)
        .set("Authorization", `Bearer ${userToken}`)
        .expect(403);

      const activeUser = {
        id: 1,
        email: "payer@local.pedxo.test",
        email_verified: true,
        is_restricted: false,
        accounts: [],
      } as User;
      userRepoMock.findOne.mockResolvedValue(activeUser);

      checkoutMock.getForPayer.mockResolvedValue({
        id: sessionId,
        merchant: "Hangaut",
        status: "pending",
        balances: { USD: 1000 },
      } as never);

      const getRes = await request(app.getHttpServer())
        .get(`/sexyyo/checkout/sessions/${sessionId}`)
        .set("Authorization", `Bearer ${userToken}`)
        .expect(200);
      expect(getRes.body).toMatchObject({
        id: sessionId,
        merchant: "Hangaut",
        balances: { USD: 1000 },
      });

      checkoutMock.pay.mockResolvedValue({
        id: sessionId,
        status: "paid",
        success_url: "http://localhost:5173/pay/return?result=success",
      } as never);
      const payRes = await request(app.getHttpServer())
        .post(`/sexyyo/checkout/sessions/${sessionId}/pay`)
        .set("Authorization", `Bearer ${userToken}`)
        .send({ currency: Currency.USD, pin: "482715" })
        .expect(200);
      expect(payRes.body).toMatchObject({
        status: "paid",
        success_url: "http://localhost:5173/pay/return?result=success",
      });

      checkoutMock.cancelByPayer.mockResolvedValue({
        id: sessionId,
        status: "cancelled",
        cancel_url: "http://localhost:5173/pay/return?result=cancelled",
      } as never);
      const cancelRes = await request(app.getHttpServer())
        .post(`/sexyyo/checkout/sessions/${sessionId}/cancel`)
        .set("Authorization", `Bearer ${userToken}`)
        .expect(200);
      expect(cancelRes.body).toMatchObject({
        status: "cancelled",
        cancel_url: "http://localhost:5173/pay/return?result=cancelled",
      });
      expect(checkoutMock.cancelByPayer).toHaveBeenCalledWith(
        activeUser,
        sessionId,
      );
    });
  });

  describe("legacy ApiKeyGuard isolation", () => {
    test("bypasses ApiKeyGuard on /sexyyo/*, keeps /sexyyo/transaction/checkout at 410 Gone, and requires PEDXO_PAY_SECRET_KEY on /account and /transaction", async () => {
      await request(app.getHttpServer())
        .post("/sexyyo/transaction/checkout")
        .expect(410);

      await request(app.getHttpServer()).get("/account/probe").expect(401);
      await request(app.getHttpServer()).get("/transaction/probe").expect(401);

      await request(app.getHttpServer())
        .get("/account/probe")
        .set("Authorization", "Bearer wrong-key")
        .expect(401);

      await request(app.getHttpServer())
        .get("/account/probe")
        .set("Authorization", "Bearer test-legacy-api-key")
        .expect(200)
        .expect({ legacy: "account" });

      await request(app.getHttpServer())
        .get("/transaction/probe")
        .set("Authorization", "Bearer test-legacy-api-key")
        .expect(200)
        .expect({ legacy: "transaction" });
    });
  });
});
