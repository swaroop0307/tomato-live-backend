import Redis from "ioredis";
import { env } from "../constants.js";

export const redis = new Redis(env.REDIS_URL, {
  maxRetriesPerRequest: null,
});

redis.on("error", (err) => {
  console.error("[redis] connection error:", err.message);
});
