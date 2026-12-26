import { z } from "zod";

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  DIRECT_URL: z.string().optional(),
  REDIS_URL: z.string().min(1, "REDIS_URL is required"),
  JWT_SECRET: z.string().min(1, "JWT_SECRET is required"),
  PAYMENT_WEBHOOK_SECRET: z.string().optional(),
  ENABLE_EVAL_HOOKS: z
    .string()
    .optional()
    .default("false")
    .transform((value) => value === "true" || value === "1"),
  DISPATCH_RADIUS_KM: z.coerce.number().positive().default(5),
  DISPATCH_OFFER_TTL_SECONDS: z.coerce.number().int().positive().default(30),
  RIDER_OFFLINE_SECONDS: z.coerce.number().int().positive().default(60),
  DISPATCH_MAX_NO_RIDER_RETRIES: z.coerce.number().int().min(0).default(6),
  DISPATCH_NO_RIDER_RETRY_MS: z.coerce.number().int().positive().default(5000),
  DISPATCH_REOFFER_COOLDOWN_SECONDS: z.coerce.number().int().min(0).default(60),
  DISPATCH_SWEEP_INTERVAL_MS: z.coerce.number().int().positive().default(10000),
  DISPATCH_SWEEP_STALE_MS: z.coerce.number().int().positive().default(60000),
  DISPATCH_SURGE_CACHE_MS: z.coerce.number().int().positive().default(5000),
  RATE_LIMIT_ENABLED: z
    .string()
    .optional()
    .default("true")
    .transform((value) => value !== "false" && value !== "0"),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().min(1).default("gemini-2.5-flash"),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  const details = parsed.error.issues
    .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
    .join("; ");
  throw new Error(`Invalid environment configuration: ${details}`);
}

export const env = parsed.data;
export const PORT = env.PORT;
export const JWT_EXPIRY = "7d";

export const DISPATCH_RADIUS_KM = env.DISPATCH_RADIUS_KM;
export const DISPATCH_OFFER_TTL_SECONDS = env.DISPATCH_OFFER_TTL_SECONDS;
export const RIDER_OFFLINE_SECONDS = env.RIDER_OFFLINE_SECONDS;
export const DISPATCH_MAX_NO_RIDER_RETRIES = env.DISPATCH_MAX_NO_RIDER_RETRIES;
export const DISPATCH_NO_RIDER_RETRY_MS = env.DISPATCH_NO_RIDER_RETRY_MS;
export const DISPATCH_REOFFER_COOLDOWN_SECONDS =
  env.DISPATCH_REOFFER_COOLDOWN_SECONDS;
export const DISPATCH_SWEEP_INTERVAL_MS = env.DISPATCH_SWEEP_INTERVAL_MS;
export const DISPATCH_SWEEP_STALE_MS = env.DISPATCH_SWEEP_STALE_MS;
export const DISPATCH_SURGE_CACHE_MS = env.DISPATCH_SURGE_CACHE_MS;
export const RATE_LIMIT_ENABLED = env.RATE_LIMIT_ENABLED;

export const REDIS_KEYS = {
  RIDERS_GEO: "riders:geo",
  RIDERS_LAST_SEEN: "riders:last_seen",
  RIDER_LOC_PREFIX: "rider:loc:",
  DISPATCH_SURGE_CACHE: "dispatch:surge:snapshot",
  RATE_LIMIT_PREFIX: "rl:",
};

export const ALLOWED_ROLES = ["CUSTOMER", "RESTAURANT", "RIDER", "ADMIN"];

export const ORDER_TRANSITIONS = {
  PLACED: ["ACCEPTED", "CANCELLED"],
  ACCEPTED: ["READY", "CANCELLED"],
  READY: ["PICKED_UP", "CANCELLED"],
  PICKED_UP: ["DELIVERED"],
  DELIVERED: [],
  CANCELLED: [],
};
