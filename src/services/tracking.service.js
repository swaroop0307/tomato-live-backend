import { REDIS_KEYS } from "../constants.js";
import { prisma } from "../db/index.js";
import { redis } from "../db/redis.js";
import { calculateOrderEta } from "./eta.service.js";

const ORDER_META_TTL_SECONDS = 4 * 60 * 60; // 4 hours
const CHANNEL_PREFIX = "order:track:";
const ORDER_META_PREFIX = "order:meta:";
const RIDER_ACTIVE_ORDERS_PREFIX = "rider:active_orders:";

const listenersByOrderId = new Map();
let subscriber = null;
let subscriberInitPromise = null;

function channelForOrder(orderId) {
  return `${CHANNEL_PREFIX}${orderId}`;
}

function orderIdFromChannel(channel) {
  return channel.startsWith(CHANNEL_PREFIX)
    ? channel.slice(CHANNEL_PREFIX.length)
    : null;
}

function getSubscriber() {
  if (subscriber) {
    return subscriber;
  }

  subscriber = redis.duplicate();
  subscriber.on("error", (err) => {
    console.error("[tracking-sub] redis error:", err.message);
  });

  subscriber.on("message", (channel, message) => {
    const orderId = orderIdFromChannel(channel);
    if (!orderId) {
      return;
    }
    const clients = listenersByOrderId.get(orderId);
    if (!clients || clients.size === 0) {
      return;
    }

    let parsed = null;
    try {
      parsed = JSON.parse(message);
    } catch {
      return;
    }

    const frame = `data: ${message}\n\n`;
    for (const res of clients) {
      try {
        res.write(frame);
      } catch {
        // Ignore broken client stream; close handler will clean up.
      }
    }

    if (parsed?.status === "DELIVERED" || parsed?.status === "CANCELLED") {
      for (const res of clients) {
        try {
          res.end();
        } catch {
          // Ignore
        }
      }
      listenersByOrderId.delete(orderId);
      void subscriber.unsubscribe(channel).catch((err) => {
        console.error("[tracking-sub] unsubscribe error:", err.message);
      });
    }
  });

  return subscriber;
}

async function readRiderLocation(riderId) {
  if (!riderId) {
    return null;
  }
  const hash = await redis.hgetall(`${REDIS_KEYS.RIDER_LOC_PREFIX}${riderId}`);
  if (!hash || hash.lat === undefined || hash.lng === undefined) {
    return null;
  }
  const lat = Number(hash.lat);
  const lng = Number(hash.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return null;
  }
  return { lat, lng };
}

function buildTrackingPayload({ type, orderId, order, riderLocation }) {
  const eta = calculateOrderEta({
    status: order.status,
    pickupLat: order.pickupLat,
    pickupLng: order.pickupLng,
    dropoffLat: order.dropoffLat,
    dropoffLng: order.dropoffLng,
    riderLocation,
  });

  return {
    type,
    order_id: orderId,
    status: order.status,
    rider_id: order.riderId ?? null,
    rider_location: riderLocation,
    ...eta,
    updated_at: new Date().toISOString(),
  };
}

/**
 * Caches order:meta and updates rider:active_orders:<riderId> without publishing.
 */
export async function syncOrderTrackingCache(order) {
  try {
    const meta = JSON.stringify({
      status: order.status,
      riderId: order.riderId ?? null,
      pickupLat: order.pickupLat,
      pickupLng: order.pickupLng,
      dropoffLat: order.dropoffLat,
      dropoffLng: order.dropoffLng,
    });

    const pipeline = redis.pipeline();
    pipeline.set(
      `${ORDER_META_PREFIX}${order.id}`,
      meta,
      "EX",
      ORDER_META_TTL_SECONDS
    );

    if (order.riderId) {
      const activeKey = `${RIDER_ACTIVE_ORDERS_PREFIX}${order.riderId}`;
      if (order.status === "READY" || order.status === "PICKED_UP") {
        pipeline.sadd(activeKey, order.id);
      } else {
        pipeline.srem(activeKey, order.id);
      }
    }

    await pipeline.exec();
  } catch (err) {
    console.error("[tracking] syncOrderTrackingCache error:", err.message);
  }
}

/**
 * Subscribes an SSE response stream to live updates for `orderId`.
 * Returns an `unsubscribe()` cleanup function.
 */
export function subscribeOrderStream(orderId, res) {
  let clients = listenersByOrderId.get(orderId);
  const isFirst = !clients || clients.size === 0;
  if (!clients) {
    clients = new Set();
    listenersByOrderId.set(orderId, clients);
  }
  clients.add(res);

  if (isFirst) {
    const sub = getSubscriber();
    const channel = channelForOrder(orderId);
    subscriberInitPromise = sub.subscribe(channel).catch((err) => {
      console.error("[tracking-sub] subscribe error:", err.message);
    });
  }

  return function unsubscribe() {
    const set = listenersByOrderId.get(orderId);
    if (!set) {
      return;
    }
    set.delete(res);
    if (set.size === 0) {
      listenersByOrderId.delete(orderId);
      if (subscriber) {
        void subscriber.unsubscribe(channelForOrder(orderId)).catch((err) => {
          console.error("[tracking-sub] unsubscribe error:", err.message);
        });
      }
    }
  };
}

/**
 * Builds the initial SSE snapshot payload for GET /api/orders/:id/track.
 */
export async function getTrackingSnapshot(order) {
  let riderLocation = null;
  try {
    riderLocation = await readRiderLocation(order.riderId);
  } catch (err) {
    console.error("[tracking] readRiderLocation error:", err.message);
  }

  return buildTrackingPayload({
    type: "snapshot",
    orderId: order.id,
    order,
    riderLocation,
  });
}

/**
 * Loads order state from Postgres, syncs Redis tracking cache, and publishes a status_update.
 */
export async function publishOrderUpdate(orderId) {
  try {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        status: true,
        riderId: true,
        pickupLat: true,
        pickupLng: true,
        dropoffLat: true,
        dropoffLng: true,
      },
    });

    if (!order) {
      return;
    }

    await syncOrderTrackingCache(order);
    const riderLocation = await readRiderLocation(order.riderId);
    const payload = buildTrackingPayload({
      type: "status_update",
      orderId: order.id,
      order,
      riderLocation,
    });

    await redis.publish(channelForOrder(order.id), JSON.stringify(payload));
  } catch (err) {
    console.error("[tracking] publishOrderUpdate error:", err.message);
  }
}

/**
 * Publishes a location_update for every active order assigned to `riderId`.
 * Performs zero Postgres queries on rider location pings.
 */
export async function publishRiderLocation(riderId, { lat, lng }) {
  try {
    const activeOrderIds = await redis.smembers(
      `${RIDER_ACTIVE_ORDERS_PREFIX}${riderId}`
    );
    if (!activeOrderIds || activeOrderIds.length === 0) {
      return;
    }

    const metaPipeline = redis.pipeline();
    for (const orderId of activeOrderIds) {
      metaPipeline.get(`${ORDER_META_PREFIX}${orderId}`);
    }
    const metaResults = await metaPipeline.exec();

    const publishPipeline = redis.pipeline();
    const riderLocation = { lat, lng };

    for (let i = 0; i < activeOrderIds.length; i += 1) {
      const orderId = activeOrderIds[i];
      const [err, rawMeta] = metaResults?.[i] ?? [null, null];
      if (err || !rawMeta) {
        continue;
      }

      let orderMeta = null;
      try {
        orderMeta = JSON.parse(rawMeta);
      } catch {
        continue;
      }

      const payload = buildTrackingPayload({
        type: "location_update",
        orderId,
        order: orderMeta,
        riderLocation,
      });

      publishPipeline.publish(
        channelForOrder(orderId),
        JSON.stringify(payload)
      );
    }

    await publishPipeline.exec();
  } catch (err) {
    console.error("[tracking] publishRiderLocation error:", err.message);
  }
}

/**
 * Closes all open SSE streams and quits the shared Redis subscriber on shutdown.
 */
export async function closeTrackingService() {
  for (const clients of listenersByOrderId.values()) {
    for (const res of clients) {
      try {
        res.end();
      } catch {
        // Ignore
      }
    }
  }
  listenersByOrderId.clear();

  if (subscriberInitPromise) {
    await subscriberInitPromise.catch(() => {});
    subscriberInitPromise = null;
  }

  if (subscriber) {
    const sub = subscriber;
    subscriber = null;
    await sub.quit().catch(() => {});
  }
}
