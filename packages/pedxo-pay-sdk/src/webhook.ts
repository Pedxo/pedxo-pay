import { createHmac, timingSafeEqual } from "crypto";
import { PedxoPayError, WebhookEvent } from "./types";

function parseSignatureHeader(header: string): { timestamp: number; signature: string } | null {
  if (!header || typeof header !== "string") {
    return null;
  }
  let timestamp: number | null = null;
  let signature = "";
  for (const part of header.split(",")) {
    const [rawKey, ...rest] = part.trim().split("=");
    const value = rest.join("=").trim();
    if (rawKey === "t") {
      const parsed = Number(value);
      if (Number.isFinite(parsed) && parsed > 0) {
        timestamp = parsed;
      }
    } else if (rawKey === "v1") {
      signature = value;
    }
  }
  if (!timestamp || !/^[0-9a-f]{64}$/i.test(signature)) {
    return null;
  }
  return { timestamp, signature };
}

export function verifyPedxoWebhookSignature(
  rawBody: string | Buffer,
  signatureHeader: string | undefined,
  webhookSecret: string,
  toleranceSeconds = 300,
): boolean {
  if (!webhookSecret || !signatureHeader || !rawBody || (Buffer.isBuffer(rawBody) && rawBody.length === 0)) {
    return false;
  }
  const parsed = parseSignatureHeader(signatureHeader);
  if (!parsed) {
    return false;
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (toleranceSeconds > 0 && Math.abs(nowSeconds - parsed.timestamp) > toleranceSeconds) {
    return false;
  }

  const payloadText = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : rawBody;
  const signedPayload = `${parsed.timestamp}.${payloadText}`;
  const expected = createHmac("sha256", webhookSecret).update(signedPayload).digest("hex");

  const actualBuf = Buffer.from(parsed.signature.toLowerCase(), "utf8");
  const expectedBuf = Buffer.from(expected.toLowerCase(), "utf8");
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(actualBuf, expectedBuf);
}

export function parsePedxoWebhookEvent(
  rawBody: string | Buffer,
  signatureHeader: string | undefined,
  webhookSecret: string,
  toleranceSeconds = 300,
): WebhookEvent {
  if (!verifyPedxoWebhookSignature(rawBody, signatureHeader, webhookSecret, toleranceSeconds)) {
    throw new PedxoPayError("Invalid or expired Pedxo webhook signature.", 401);
  }
  const payloadText = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : rawBody;
  try {
    return JSON.parse(payloadText) as WebhookEvent;
  } catch (err) {
    throw new PedxoPayError("Malformed Pedxo webhook JSON payload.", 400, err);
  }
}
