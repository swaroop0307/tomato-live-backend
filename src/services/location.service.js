import {
  DISPATCH_RADIUS_KM,
  REDIS_KEYS,
  RIDER_OFFLINE_SECONDS,
} from "../constants.js";
import { redis } from "../db/redis.js";

/**
 * Records a rider's live GPS location strictly in Redis (zero Postgres writes).
 * Uses GEOADD (lng first!), ZADD for last_seen tracking, HSET for latest coords,
 * and an expiring online presence key.
 */
export async function recordRiderLocation({ riderId, lat, lng }) {
  const nowMs = Date.now();
  const locKey = `${REDIS_KEYS.RIDER_LOC_PREFIX}${riderId}`;
  const onlineKey = `${REDIS_KEYS.RIDER_ONLINE_PREFIX}${riderId}`;

  const pipeline = redis.pipeline();
  pipeline.geoadd(REDIS_KEYS.RIDERS_GEO, lng, lat, riderId);
  pipeline.zadd(REDIS_KEYS.RIDERS_LAST_SEEN, nowMs, riderId);
  pipeline.hset(
    locKey,
    "lat",
    String(lat),
    "lng",
    String(lng),
    "ts",
    String(nowMs)
  );
  pipeline.expire(locKey, RIDER_OFFLINE_SECONDS * 2);
  pipeline.set(onlineKey, "1", "EX", RIDER_OFFLINE_SECONDS);

  const results = await pipeline.exec();
  if (results) {
    for (const [err] of results) {
      if (err) {
        throw err;
      }
    }
  }

  return {
    riderId,
    status: "ONLINE",
    lat,
    lng,
    lastSeenAt: new Date(nowMs).toISOString(),
  };
}

/**
 * Finds nearest online riders within `radiusKm` sorted ascending by distance.
 * Lazily removes riders silent for >= RIDER_OFFLINE_SECONDS from Redis GEO & last_seen sets.
 */
export async function findNearestOnlineRiderIds({
  lat,
  lng,
  radiusKm = DISPATCH_RADIUS_KM,
  excludeIds = [],
}) {
  const rawMatches = await redis.geosearch(
    REDIS_KEYS.RIDERS_GEO,
    "FROMLONLAT",
    lng,
    lat,
    "BYRADIUS",
    radiusKm,
    "km",
    "ASC",
    "WITHDIST"
  );

  if (!Array.isArray(rawMatches) || rawMatches.length === 0) {
    return [];
  }

  const checkPipeline = redis.pipeline();
  for (const entry of rawMatches) {
    checkPipeline.zscore(REDIS_KEYS.RIDERS_LAST_SEEN, entry[0]);
  }
  const scores = await checkPipeline.exec();

  const cutoffMs = Date.now() - RIDER_OFFLINE_SECONDS * 1000;
  const excludeSet = new Set(excludeIds);
  const staleRiderIds = [];
  const candidates = [];

  for (let i = 0; i < rawMatches.length; i += 1) {
    const [riderId, distStr] = rawMatches[i];
    const [scoreErr, scoreVal] = scores?.[i] ?? [null, null];
    const lastSeenMs = !scoreErr && scoreVal !== null ? Number(scoreVal) : NaN;

    if (Number.isNaN(lastSeenMs) || lastSeenMs <= cutoffMs) {
      staleRiderIds.push(riderId);
      continue;
    }

    if (excludeSet.has(riderId)) {
      continue;
    }

    candidates.push({
      riderId,
      distanceKm: Number(distStr),
    });
  }

  if (staleRiderIds.length > 0) {
    const cleanupPipeline = redis.pipeline();
    cleanupPipeline.zrem(REDIS_KEYS.RIDERS_GEO, ...staleRiderIds);
    cleanupPipeline.zrem(REDIS_KEYS.RIDERS_LAST_SEEN, ...staleRiderIds);
    await cleanupPipeline.exec();
  }

  return candidates;
}
