import * as bcrypt from "bcrypt";
import { SexyyoAuthService } from "./sexyyo-auth.service";

const nextPin = "482715";

function fixture(previousPin: string | null) {
  const repository = {
    findOne: jest.fn().mockResolvedValue({ id: 1, transaction_pin: previousPin }),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
  };
  const service = new SexyyoAuthService(repository as never, {} as never, {} as never, {} as never);
  return { repository, service };
}

describe("transaction PIN changes", () => {
  it("allows a first PIN only if no PIN exists", async () => {
    const { repository, service } = fixture(null);
    await service.setPin(1, { pin: nextPin });
    const [criteria, update] = repository.update.mock.calls[0];
    expect(criteria.id).toBe(1);
    expect(criteria.transaction_pin.type).toBe("isNull");
    expect(await bcrypt.compare(nextPin, update.transaction_pin)).toBe(true);
  });

  it("rejects replacing a PIN without the current PIN", async () => {
    const { repository, service } = fixture(await bcrypt.hash("739284", 4));
    await expect(service.setPin(1, { pin: nextPin })).rejects.toThrow("Current transaction PIN");
    expect(repository.update).not.toHaveBeenCalled();
  });

  it("rejects an incorrect current PIN", async () => {
    const { repository, service } = fixture(await bcrypt.hash("739284", 4));
    await expect(service.setPin(1, { pin: nextPin, current_pin: "135790" })).rejects.toThrow("Current transaction PIN");
    expect(repository.update).not.toHaveBeenCalled();
  });

  it("requires the correct current PIN and protects against concurrent changes", async () => {
    const previous = await bcrypt.hash("739284", 4);
    const { repository, service } = fixture(previous);
    await service.setPin(1, { pin: nextPin, current_pin: "739284" });
    expect(repository.update.mock.calls[0][0]).toEqual({ id: 1, transaction_pin: previous });
    expect(await bcrypt.compare(nextPin, repository.update.mock.calls[0][1].transaction_pin)).toBe(true);
  });

  it("rejects a stale update without overwriting another PIN", async () => {
    const { repository, service } = fixture(null);
    repository.update.mockResolvedValue({ affected: 0 });
    await expect(service.setPin(1, { pin: nextPin })).rejects.toThrow("PIN changed");
  });
});
