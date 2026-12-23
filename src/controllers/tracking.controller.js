import { prisma } from "../db/index.js";
import {
  getTrackingSnapshot,
  subscribeOrderStream,
  syncOrderTrackingCache,
} from "../services/tracking.service.js";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { orderIdParamSchema } from "../utils/schemas.js";
import { validateParams } from "../utils/validate.js";

const HEARTBEAT_INTERVAL_MS = 15_000;

function assertOrderOwnership(user, order) {
  if (user.role === "ADMIN") {
    return;
  }
  if (user.role === "CUSTOMER" && order.customerId === user.id) {
    return;
  }
  if (user.role === "RESTAURANT" && order.restaurantId === user.id) {
    return;
  }
  if (user.role === "RIDER" && order.riderId === user.id) {
    return;
  }
  throw new ApiError(403, "FORBIDDEN", "You do not have access to this order");
}

export const trackOrder = asyncHandler(async (req, res) => {
  if (!req.user) {
    throw new ApiError(401, "UNAUTHORIZED", "Authentication required");
  }

  const { id } = validateParams(
    orderIdParamSchema,
    req.params,
    "Invalid order ID"
  );

  const order = await prisma.order.findUnique({
    where: { id },
    select: {
      id: true,
      status: true,
      customerId: true,
      restaurantId: true,
      riderId: true,
      pickupLat: true,
      pickupLng: true,
      dropoffLat: true,
      dropoffLng: true,
    },
  });

  if (!order) {
    throw new ApiError(404, "ORDER_NOT_FOUND", "Order not found");
  }

  assertOrderOwnership(req.user, order);

  // Self-heal Redis tracking cache if order is active with a rider.
  if (
    order.riderId &&
    (order.status === "READY" || order.status === "PICKED_UP")
  ) {
    await syncOrderTrackingCache(order);
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();

  const snapshot = await getTrackingSnapshot(order);
  res.write(`data: ${JSON.stringify(snapshot)}\n\n`);

  if (order.status === "DELIVERED" || order.status === "CANCELLED") {
    res.end();
    return;
  }

  const unsubscribe = subscribeOrderStream(order.id, res);
  const heartbeat = setInterval(() => {
    try {
      res.write(": heartbeat\n\n");
    } catch {
      // Ignore
    }
  }, HEARTBEAT_INTERVAL_MS);

  req.on("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
});
