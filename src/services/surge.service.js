import {
  DISPATCH_RADIUS_KM,
  DISPATCH_SURGE_CACHE_MS,
  REDIS_KEYS,
  RIDER_OFFLINE_SECONDS,
} from "../constants.js";
import { prisma } from "../db/index.js";
import { redis } from "../db/redis.js";

/**
 * Maps live demand-to-supply ratio into actionable surge parameters.
 * Dispatch uses searchRadiusKm, maxPickupKm, and maxDetourKm dynamically.
 */
export function computeSurgeTier(pendingReadyOrders, onlineRiders) {
  const demandRatio =
    onlineRiders > 0
      ? Number((pendingReadyOrders / onlineRiders).toFixed(2))
      : pendingReadyOrders > 0
        ? pendingReadyOrders
        : 0;

  if (demandRatio >= 2.0) {
    return {
      surgeLevel: "SURGE",
      surgeMultiplier: 2.0,
      searchRadiusKm: Math.max(DISPATCH_RADIUS_KM, 10),
      maxPickupKm: 4.5,
      maxDetourKm: 5.0,
      demandRatio,
    };
  }

  if (demandRatio >= 1.0) {
    return {
      surgeLevel: "HIGH",
      surgeMultiplier: 1.5,
      searchRadiusKm: Math.max(DISPATCH_RADIUS_KM, 8),
      maxPickupKm: 3.5,
      maxDetourKm: 4.0,
      demandRatio,
    };
  }

  if (demandRatio >= 0.5) {
    return {
      surgeLevel: "NORMAL",
      surgeMultiplier: 1.0,
      searchRadiusKm: DISPATCH_RADIUS_KM,
      maxPickupKm: 2.5,
      maxDetourKm: 2.5,
      demandRatio,
    };
  }

  return {
    surgeLevel: "LOW",
    surgeMultiplier: 1.0,
    searchRadiusKm: DISPATCH_RADIUS_KM,
    maxPickupKm: 2.5,
    maxDetourKm: 2.5,
    demandRatio,
  };
}

/**
 * Returns the current live surge snapshot, cached in Redis for DISPATCH_SURGE_CACHE_MS.
 * Fails safely to normal baseline parameters if Redis or DB is momentarily unavailable.
 */
export async function getSurgeSnapshot({ fresh = false } = {}) {
  if (!fresh) {
    try {
      const cached = await redis.get(REDIS_KEYS.DISPATCH_SURGE_CACHE);
      if (cached) {
        return JSON.parse(cached);
      }
    } catch (err) {
      console.error("[surge] cache read error:", err.message);
    }
  }

  const cutoffMs = Date.now() - RIDER_OFFLINE_SECONDS * 1000;
  const [onlineRiders, pendingReadyOrders] = await Promise.all([
    redis
      .zcount(REDIS_KEYS.RIDERS_LAST_SEEN, cutoffMs, "+inf")
      .catch(() => 0),
    prisma.order.count({
      where: { status: "READY", riderId: null },
    }),
  ]);

  const tier = computeSurgeTier(pendingReadyOrders, onlineRiders);
  const snapshot = {
    ...tier,
    pendingReadyOrders,
    onlineRiders,
    computedAt: new Date().toISOString(),
  };

  try {
    await redis.set(
      REDIS_KEYS.DISPATCH_SURGE_CACHE,
      JSON.stringify(snapshot),
      "PX",
      DISPATCH_SURGE_CACHE_MS
    );
  } catch (err) {
    console.error("[surge] cache write error:", err.message);
  }

  return snapshot;
}
