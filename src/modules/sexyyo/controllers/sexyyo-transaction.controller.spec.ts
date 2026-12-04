import { GoneException } from "@nestjs/common";
import { SexyyoTransactionController } from "./sexyyo-transaction.controller";

describe("legacy checkout", () => {
  it("rejects browser-supplied checkout amounts without debiting a wallet", () => {
    const transactionService = { checkout: jest.fn() };
    const controller = new SexyyoTransactionController(transactionService as never);

    expect(() => controller.checkout()).toThrow(GoneException);
    expect(transactionService.checkout).not.toHaveBeenCalled();
  });
});
