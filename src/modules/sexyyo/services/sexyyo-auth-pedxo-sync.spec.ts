import * as bcrypt from "bcrypt";
import { SexyyoAuthService } from "./sexyyo-auth.service";

function createRepos(existingUser: any = null) {
  let savedUser = existingUser;
  const userRepo = {
    findOne: jest.fn().mockImplementation(async () => savedUser),
    create: jest.fn().mockImplementation((data) => ({ id: 10, accounts: [], ...data })),
    save: jest.fn().mockImplementation(async (data) => {
      savedUser = { id: 10, accounts: [], ...data };
      return savedUser;
    }),
    update: jest.fn().mockImplementation(async (_id, patch) => {
      if (savedUser) {
        savedUser = { ...savedUser, ...patch };
      }
      return { affected: 1 };
    }),
  };

  const accountRepo = {
    find: jest.fn().mockResolvedValue([
      { id: 1, currency: "NGN", type: "saving", account_number: "1000000001", balance: 0 },
      { id: 2, currency: "USD", type: "saving", account_number: "1000000002", balance: 0 },
      { id: 3, currency: "GBP", type: "saving", account_number: "1000000003", balance: 0 },
      { id: 4, currency: "EUR", type: "saving", account_number: "1000000004", balance: 0 },
      { id: 5, currency: "USDT", type: "saving", account_number: "1000000005", balance: 0 },
      { id: 6, currency: "USDC", type: "saving", account_number: "1000000006", balance: 0 },
    ]),
  };

  const jwtService = {
    signAsync: jest.fn().mockResolvedValue("wallet-jwt-token"),
  };

  const mailService = {
    sendOtpEmail: jest.fn().mockResolvedValue({ sent: true }),
  };

  const service = new SexyyoAuthService(
    userRepo as never,
    accountRepo as never,
    jwtService as never,
    mailService as never
  );

  return { service, userRepo, mailService };
}

describe("Pedxo.com federated login & registration sync", () => {
  const originalFetch = global.fetch;
  const originalUrl = process.env.PEDXO_MAIN_API_URL;

  beforeEach(() => {
    process.env.PEDXO_MAIN_API_URL = "https://pedxo-back-project.onrender.com";
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalUrl === undefined) {
      delete process.env.PEDXO_MAIN_API_URL;
    } else {
      process.env.PEDXO_MAIN_API_URL = originalUrl;
    }
  });

  it("syncs password and logs in a legacy Pedxo.com user with password=null", async () => {
    const legacyUser = {
      id: 7,
      email: "victor@pedxo.com",
      password: null,
      transaction_pin: null,
      first_name: "Victor",
      last_name: "Chukwuma",
      email_verified: false,
      is_restricted: false,
      accounts: [],
    };
    const { service, userRepo } = createRepos(legacyUser);

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        accessToken: "main-token",
        result: { email: "victor@pedxo.com", firstName: "Victor", lastName: "Chukwuma" },
      }),
    } as never);

    const res = await service.login({
      email: "victor@pedxo.com",
      password: "MyPedxoPassword!1",
    });

    expect(res.token).toBe("wallet-jwt-token");
    expect(res.user.email_verified).toBe(true);
    expect(userRepo.update).toHaveBeenCalledTimes(1);
    const updatedPatch = userRepo.update.mock.calls[0][1];
    expect(await bcrypt.compare("MyPedxoPassword!1", updatedPatch.password)).toBe(true);
  });

  it("auto-provisions and logs in a Pedxo.com user not yet in pedxo-pay DB", async () => {
    const { service, userRepo } = createRepos(null);

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        accessToken: "main-token",
        result: { email: "newmain@pedxo.com", firstName: "Ada", lastName: "Okafor" },
      }),
    } as never);

    const res = await service.login({
      email: "newmain@pedxo.com",
      password: "StrongMainPass!9",
    });

    expect(res.token).toBe("wallet-jwt-token");
    expect(res.user.first_name).toBe("Ada");
    expect(userRepo.save).toHaveBeenCalledTimes(1);
  });

  it("rejects wrong password against Pedxo.com with 401", async () => {
    const legacyUser = {
      id: 8,
      email: "wrong@pedxo.com",
      password: null,
      email_verified: false,
      is_restricted: false,
      accounts: [],
    };
    const { service } = createRepos(legacyUser);

    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      json: async () => ({ message: "Invalid Credentials" }),
    } as never);

    await expect(
      service.login({ email: "wrong@pedxo.com", password: "BadPassword!1" })
    ).rejects.toThrow("Invalid email or password.");
  });

  it("prompts email verification if Pedxo.com account is unverified", async () => {
    const { service } = createRepos(null);

    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      json: async () => ({
        message: "You have to verify you account before logging in. Check your mail for otp",
      }),
    } as never);

    await expect(
      service.login({ email: "unverified@pedxo.com", password: "ValidPass!1" })
    ).rejects.toThrow("verify your Pedxo.com email address");
  });

  it("blocks restricted users even when Pedxo.com password is valid", async () => {
    const restrictedUser = {
      id: 9,
      email: "blocked@pedxo.com",
      password: null,
      is_restricted: true,
      restriction_reason: "Compliance review",
      accounts: [],
    };
    const { service } = createRepos(restrictedUser);

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        accessToken: "main-token",
        result: { email: "blocked@pedxo.com", firstName: "Blocked", lastName: "User" },
      }),
    } as never);

    await expect(
      service.login({ email: "blocked@pedxo.com", password: "ValidPass!1" })
    ).rejects.toThrow("Compliance review");
  });

  it("activates legacy password=null user during register() when Pedxo.com password matches", async () => {
    const legacyUser = {
      id: 11,
      email: "signup@pedxo.com",
      password: null,
      transaction_pin: null,
      first_name: "Sam",
      last_name: "Lee",
      email_verified: false,
      is_restricted: false,
      accounts: [],
    };
    const { service, mailService } = createRepos(legacyUser);

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        accessToken: "main-token",
        result: { email: "signup@pedxo.com", firstName: "Sam", lastName: "Lee" },
      }),
    } as never);

    const res = await service.register({
      email: "signup@pedxo.com",
      password: "MyPedxoPassword!1",
      first_name: "Sam",
      last_name: "Lee",
      transaction_pin: "482715",
    });

    expect(res.token).toBe("wallet-jwt-token");
    expect(res.user.email_verified).toBe(true);
    expect(res.user.has_pin).toBe(true);
    expect(mailService.sendOtpEmail).not.toHaveBeenCalled();
  });
});
