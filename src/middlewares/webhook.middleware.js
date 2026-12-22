import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "../constants.js";
import { ApiError } from "../utils/ApiError.js";

const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;
const TIMESTAMP_REGEX = /^\d+$/;
const MAX_TIMESTAMP_SKEW_SECONDS = 300;

function invalidSignature() {
  return new ApiError(
    401,
    "INVALID_WEBHOOK_SIGNATURE",
    "Invalid webhook signature"
  );
}

/**
 * Parses `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256>`.
 */
function parseSignatureHeader(headerValue) {
  const parts = {};
  for (const segment of headerValue.split(",")) {
    const eqIndex = segment.indexOf("=");
    if (eqIndex === -1) {
      return null;
    }
    const key = segment.slice(0, eqIndex).trim();
    const value = segment.slice(eqIndex + 1).trim();
    if (!key || !value) {
      return null;
    }
    parts[key] = value;
  }

  const timestampStr = parts.t;
  const v1Hex = parts.v1?.toLowerCase();

  if (!timestampStr || !TIMESTAMP_REGEX.test(timestampStr)) {
    return null;
  }
  if (!v1Hex || !SHA256_HEX_REGEX.test(v1Hex)) {
    return null;
  }

  const timestamp = Number(timestampStr);
  if (!Number.isSafeInteger(timestamp)) {
    return null;
  }

  return { timestampStr, timestamp, v1Hex };
}

/**
 * Verifies `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`
 * using constant-time comparison and a 300-second replay window.
 */
export function verifyPaymentWebhook(req, _res, next) {
  if (!env.PAYMENT_WEBHOOK_SECRET) {
    next(
      new ApiError(
        500,
        "INTERNAL_SERVER_ERROR",
        "Payment webhook secret is not configured"
      )
    );
    return;
  }

  const rawHeader = req.get("x-signature");
  if (!rawHeader || !Buffer.isBuffer(req.rawBody)) {
    next(invalidSignature());
    return;
  }

  const parsed = parseSignatureHeader(rawHeader);
  if (!parsed) {
    next(invalidSignature());
    return;
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - parsed.timestamp) > MAX_TIMESTAMP_SKEW_SECONDS) {
    next(invalidSignature());
    return;
  }

  const signedPayload = Buffer.concat([
    Buffer.from(`${parsed.timestampStr}.`),
    req.rawBody,
  ]);
  const expectedDigest = createHmac("sha256", env.PAYMENT_WEBHOOK_SECRET)
    .update(signedPayload)
    .digest();
  const providedDigest = Buffer.from(parsed.v1Hex, "hex");

  if (
    providedDigest.length !== expectedDigest.length ||
    !timingSafeEqual(providedDigest, expectedDigest)
  ) {
    next(invalidSignature());
    return;
  }

  next();
}
