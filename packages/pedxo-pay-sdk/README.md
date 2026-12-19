# `pedxo-pay` — Pedxo Pay Checkout SDK

Accept Pedxo Wallet payments in any marketplace or booking platform in minutes — Paystack-style.

## 1. Register Your Marketplace Once

Run on `pedxo-pay` to get your `PEDXO_PAY_MERCHANT_KEY` and `PEDXO_PAY_WEBHOOK_SECRET`:

```bash
npm run merchant:create -- my-store "My Store" owner@pedxo.com https://api.mystore.com/webhooks/pedxo https://mystore.com
```

---

## 2. Backend Integration (Node / Express / NestJS / Next.js)

Install the package:

```bash
npm install pedxo-pay
```

### Initialize the client

```ts
import { PedxoPay } from "pedxo-pay";

export const pedxo = new PedxoPay({
  merchantKey: process.env.PEDXO_MERCHANT_SECRET_KEY!,
  webhookSecret: process.env.PEDXO_WEBHOOK_SECRET!,
  baseUrl: process.env.PEDXO_API_URL, // optional, defaults to https://pedxo-pay-702a.onrender.com
});
```

### Create a checkout session (when user clicks "Pay with Pedxo")

```ts
const session = await pedxo.checkout.createSession({
  merchant_order_id: `order_${booking.id}`,
  usd_amount_minor: 5000, // $50.00 in USD cents
  description: "VIP Event Ticket",
  items: [{ name: "VIP Ticket", quantity: 1 }],
  expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
  success_url: "https://mystore.com/pay/return?orderId=123&result=success",
  cancel_url: "https://mystore.com/pay/return?orderId=123&result=cancelled",
});

// Send session.checkout_url to your frontend so it redirects the customer
return { checkout_url: session.checkout_url, session_id: session.id };
```

### Verify signed webhooks (`checkout.paid`, `checkout.cancelled`, `checkout.expired`, `checkout.refunded`)

> **Important:** Pass the raw request body (`req.rawBody` / `Buffer`) so the HMAC signature matches byte-for-byte.

```ts
const event = pedxo.webhooks.parseEvent(
  req.rawBody,
  req.headers["pedxo-signature"] as string,
);

if (event.type === "checkout.paid") {
  // Idempotently mark order paid & issue ticket/product
} else if (event.type === "checkout.cancelled" || event.type === "checkout.expired") {
  // Release held inventory/spots
}
```

### Fallback status polling & refunds

```ts
const latest = await pedxo.checkout.getSession(sessionId);
// or refund:
await pedxo.checkout.refundSession(sessionId);
```

---

## 3. Frontend Integration (React / Browser)

```ts
import { redirectToCheckout, pollCheckoutStatus } from "pedxo-pay/browser";

// 1. Redirect user to Pedxo Wallet
redirectToCheckout(data.checkout_url);

// 2. On your /pay/return page, poll your backend until confirmed or non-paid
const result = await pollCheckoutStatus({
  fetchStatus: () => fetch(`/api/orders/${orderId}/payment-status`).then((r) => r.json()),
});
```
