import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "../constants.js";
import { ApiError } from "../utils/ApiError.js";

const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;

/**
 * Verifies the HMAC-SHA256 signature of the raw JSON webhook body.
 * Accepts either a raw 64-char hex digest or `sha256=<hex>`.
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

  const rawSignature = req.header("x-webhook-signature");
  if (!rawSignature || !Buffer.isBuffer(req.rawBody)) {
    next(
      new ApiError(
        401,
        "INVALID_WEBHOOK_SIGNATURE",
        "Invalid webhook signature"
      )
    );
    return;
  }

  const trimmed = rawSignature.trim().toLowerCase();
  const normalizedHex = trimmed.startsWith("sha256=")
    ? trimmed.slice("sha256=".length)
    : trimmed;

  if (!SHA256_HEX_REGEX.test(normalizedHex)) {
    next(
      new ApiError(
        401,
        "INVALID_WEBHOOK_SIGNATURE",
        "Invalid webhook signature"
      )
    );
    return;
  }

  const expectedDigest = createHmac("sha256", env.PAYMENT_WEBHOOK_SECRET)
    .update(req.rawBody)
    .digest();
  const providedDigest = Buffer.from(normalizedHex, "hex");

  if (
    providedDigest.length !== expectedDigest.length ||
    !timingSafeEqual(providedDigest, expectedDigest)
  ) {
    next(
      new ApiError(
        401,
        "INVALID_WEBHOOK_SIGNATURE",
        "Invalid webhook signature"
      )
    );
    return;
  }

  next();
}
