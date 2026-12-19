import { createHmac } from "crypto";
import {
  PedxoPay,
  PedxoPayError,
  verifyPedxoWebhookSignature,
  parsePedxoWebhookEvent,
  pollCheckoutStatus,
} from "../src";

describe("@pedxo/pay SDK", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("creates, fetches, cancels, and refunds checkout sessions with X-Pedxo-Merchant-Key", async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      text: async () =>
        JSON.stringify({
          id: "sess-1",
          merchant_order_id: "ord-1",
          usd_amount_minor: 5000,
          description: "Ticket",
          items: [{ name: "VIP", quantity: 1 }],
          status: "pending",
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          success_url: "https://example.com/ok",
          cancel_url: "https://example.com/cancel",
          checkout_url: "https://wallet.pedxo.com/checkout?session=sess-1",
        }),
    });
    global.fetch = fetchMock as never;

    const pedxo = new PedxoPay({
      merchantKey: "mk_test_123",
      baseUrl: "https://pedxo-pay.example.com/",
    });

    const created = await pedxo.checkout.createSession({
      merchant_order_id: "ord-1",
      usd_amount_minor: 5000,
      description: "Ticket",
      items: [{ name: "VIP", quantity: 1 }],
      expires_at: new Date(Date.now() + 600_000).toISOString(),
      success_url: "https://example.com/ok",
      cancel_url: "https://example.com/cancel",
    });

    expect(created.id).toBe("sess-1");
    expect(fetchMock).toHaveBeenCalledWith(
      "https://pedxo-pay.example.com/sexyyo/merchant/checkout-sessions",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "X-Pedxo-Merchant-Key": "mk_test_123" }),
      }),
    );

    await pedxo.checkout.getSession("sess-1");
    await pedxo.checkout.cancelSession("sess-1");
    await pedxo.checkout.refundSession("sess-1");
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("throws PedxoPayError on non-2xx API responses", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 401,
      text: async () => JSON.stringify({ message: "Invalid merchant key" }),
    }) as never;

    const pedxo = new PedxoPay({ merchantKey: "bad_key" });
    await expect(pedxo.checkout.getSession("sess-1")).rejects.toThrow(PedxoPayError);
  });

  it("verifies valid HMAC webhook signatures and rejects tampered or expired ones", () => {
    const secret = "whsec_test_secret";
    const body = JSON.stringify({ id: "evt_1", type: "checkout.paid", data: { id: "sess-1" } });
    const now = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", secret).update(`${now}.${body}`).digest("hex");
    const header = `t=${now},v1=${sig}`;

    expect(verifyPedxoWebhookSignature(body, header, secret)).toBe(true);
    expect(parsePedxoWebhookEvent(body, header, secret).type).toBe("checkout.paid");
    expect(verifyPedxoWebhookSignature(`${body} `, header, secret)).toBe(false);

    const oldTs = now - 600;
    const oldSig = createHmac("sha256", secret).update(`${oldTs}.${body}`).digest("hex");
    expect(verifyPedxoWebhookSignature(body, `t=${oldTs},v1=${oldSig}`, secret, 300)).toBe(false);
  });

  it("polls checkout status until a terminal status is reached", async () => {
    let calls = 0;
    const result = await pollCheckoutStatus({
      intervalMs: 1,
      maxAttempts: 5,
      fetchStatus: async () => {
        calls++;
        return { status: calls < 3 ? "awaiting_payment" : "confirmed" };
      },
    });
    expect(calls).toBe(3);
    expect(result.status).toBe("confirmed");
  });
});
