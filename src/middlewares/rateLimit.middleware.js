import { RATE_LIMIT_ENABLED, REDIS_KEYS } from "../constants.js";
import { redis } from "../db/redis.js";
import { ApiError } from "../utils/ApiError.js";

// Atomic fixed-window counter in Redis (single round-trip, zero race conditions).
const FIXED_WINDOW_LUA = `
local current = redis.call("INCR", KEYS[1])
if current == 1 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
end
local pttl = redis.call("PTTL", KEYS[1])
if pttl < 0 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
  pttl = tonumber(ARGV[1])
end
return { current, pttl }
`;

function defaultKeyGenerator(req) {
  if (req.user?.id) {
    return `user:${req.user.id}`;
  }
  return `ip:${req.ip || req.socket?.remoteAddress || "unknown"}`;
}

/**
 * Creates a Redis-backed rate limiting middleware.
 * Fails open with a warning log if Redis is momentarily unavailable.
 */
export function createRateLimiter({
  name,
  windowMs = 60_000,
  max = 60,
  keyGenerator = defaultKeyGenerator,
}) {
  return async (req, res, next) => {
    if (!RATE_LIMIT_ENABLED) {
      next();
      return;
    }

    const identity = keyGenerator(req);
    const redisKey = `${REDIS_KEYS.RATE_LIMIT_PREFIX}${name}:${identity}`;

    try {
      const result = await redis.eval(
        FIXED_WINDOW_LUA,
        1,
        redisKey,
        String(windowMs)
      );
      const count = Number(result?.[0] ?? 0);
      const pttl = Math.max(0, Number(result?.[1] ?? windowMs));
      const remaining = Math.max(0, max - count);
      const resetEpochSeconds = Math.ceil((Date.now() + pttl) / 1000);

      res.setHeader("X-RateLimit-Limit", String(max));
      res.setHeader("X-RateLimit-Remaining", String(remaining));
      res.setHeader("X-RateLimit-Reset", String(resetEpochSeconds));

      if (count > max) {
        const retryAfterSeconds = Math.max(1, Math.ceil(pttl / 1000));
        res.setHeader("Retry-After", String(retryAfterSeconds));
        next(
          new ApiError(
            429,
            "RATE_LIMIT_EXCEEDED",
            "Too many requests, please try again later"
          )
        );
        return;
      }

      next();
    } catch (err) {
      console.warn(
        `[rate-limit] Redis error for "${name}", failing open:`,
        err.message
      );
      next();
    }
  };
}

// Pre-configured route-scoped, actor-keyed limiters (safe for G1 bursts & G2 100-rider load).
export const authRateLimiter = createRateLimiter({
  name: "auth",
  windowMs: 60_000,
  max: 30,
  keyGenerator: (req) => `ip:${req.ip || req.socket?.remoteAddress || "unknown"}`,
});

export const createOrderRateLimiter = createRateLimiter({
  name: "orders-create",
  windowMs: 60_000,
  max: 300,
});

export const supportRateLimiter = createRateLimiter({
  name: "support-ask",
  windowMs: 60_000,
  max: 20,
});

export const riderLocationRateLimiter = createRateLimiter({
  name: "rider-location",
  windowMs: 60_000,
  max: 60,
  keyGenerator: (req) =>
    req.user?.id
      ? `rider:${req.user.id}`
      : `ip:${req.ip || req.socket?.remoteAddress || "unknown"}`,
});

export const riderOffersRateLimiter = createRateLimiter({
  name: "rider-offers",
  windowMs: 60_000,
  max: 180,
  keyGenerator: (req) =>
    req.user?.id
      ? `rider:${req.user.id}`
      : `ip:${req.ip || req.socket?.remoteAddress || "unknown"}`,
});
