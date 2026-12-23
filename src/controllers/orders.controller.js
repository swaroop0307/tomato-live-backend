import pkg from "@prisma/client";
import { ORDER_TRANSITIONS } from "../constants.js";
import { prisma } from "../db/index.js";
import { cancelPendingOffersForOrder } from "../models/dispatchOffer.model.js";
import {
  createIdempotencyKey,
  findIdempotencyKey,
} from "../models/idempotencyKey.model.js";
import {
  atomicUpdateOrderStatus,
  createOrder as createOrderRecord,
  findOrderById,
  findOrderByIdWithDetails,
  findOrderByIdWithSummaryOrThrow,
  findOrderOwnershipById,
  listOrders as listOrderRecords,
} from "../models/order.model.js";
import {
  createOrderEvent,
  listOrderEvents as listOrderEventRecords,
} from "../models/orderEvent.model.js";
import { findRestaurantById } from "../models/restaurant.model.js";
import { decrementRiderActiveOrders } from "../models/rider.model.js";
import { enqueueOrderDispatch } from "../queues/dispatch.queue.js";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import {
  computeRequestHash,
  computeTotalCents,
  formatCents,
  formatOrderResponse,
  serializeOrder,
} from "../utils/orderHelpers.js";
import {
  cancelOrderSchema,
  createOrderSchema,
  listOrdersQuerySchema,
  orderIdParamSchema,
  transitionBodySchema,
  updateOrderStatusSchema,
} from "../utils/schemas.js";
import {
  validateBody,
  validateParams,
  validateQuery,
} from "../utils/validate.js";

const { Prisma } = pkg;

const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

const TRANSITION_CONFIG = {
  accept: {
    targetStatus: "ACCEPTED",
    eventType: "ORDER_ACCEPTED",
    timestampField: "acceptedAt",
  },
  ready: {
    targetStatus: "READY",
    eventType: "ORDER_READY",
    timestampField: "readyAt",
  },
  pickup: {
    targetStatus: "PICKED_UP",
    eventType: "ORDER_PICKED_UP",
    timestampField: "pickedUpAt",
  },
  deliver: {
    targetStatus: "DELIVERED",
    eventType: "ORDER_DELIVERED",
    timestampField: "deliveredAt",
  },
  cancel: {
    targetStatus: "CANCELLED",
    eventType: "ORDER_CANCELLED",
    timestampField: "cancelledAt",
  },
};

function normalizeIdempotencyKey(rawKey) {
  if (rawKey === undefined) {
    return undefined;
  }
  const trimmed = rawKey.trim();
  if (!trimmed) {
    throw new ApiError(
      400,
      "VALIDATION_ERROR",
      "Idempotency-Key header cannot be blank"
    );
  }
  if (trimmed.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw new ApiError(
      400,
      "VALIDATION_ERROR",
      `Idempotency-Key must be at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`
    );
  }
  return trimmed;
}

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

function assertTransitionRoleOwnership(user, order, action) {
  if (user.role === "ADMIN") {
    return;
  }

  if (action === "accept" || action === "ready") {
    if (user.role === "RESTAURANT" && order.restaurantId === user.id) {
      return;
    }
    throw new ApiError(
      403,
      "FORBIDDEN",
      "Only the owning restaurant or ADMIN can perform this action"
    );
  }

  if (action === "pickup" || action === "deliver") {
    if (user.role === "RIDER" && order.riderId === user.id) {
      return;
    }
    throw new ApiError(
      403,
      "FORBIDDEN",
      "Only the assigned rider or ADMIN can perform this action"
    );
  }

  if (action === "cancel") {
    if (user.role === "CUSTOMER" && order.customerId === user.id) {
      return;
    }
    if (user.role === "RESTAURANT" && order.restaurantId === user.id) {
      return;
    }
    throw new ApiError(
      403,
      "FORBIDDEN",
      "You do not have permission to cancel this order"
    );
  }
}

async function replayOrConflict(key, userId, requestHash) {
  const existing = await findIdempotencyKey(key);
  if (!existing) {
    return null;
  }
  if (existing.userId !== userId || existing.requestHash !== requestHash) {
    throw new ApiError(
      409,
      "IDEMPOTENCY_KEY_CONFLICT",
      "Idempotency key was already used with a different user or request payload"
    );
  }
  return {
    statusCode: existing.responseStatus,
    body: existing.responseBody,
    replayed: true,
  };
}

async function transitionOrder(user, orderId, action, options = {}) {
  const config = TRANSITION_CONFIG[action];

  const response = await prisma.$transaction(async (tx) => {
    const order = await findOrderById(orderId, tx);

    if (!order) {
      throw new ApiError(404, "ORDER_NOT_FOUND", "Order not found");
    }

    assertTransitionRoleOwnership(user, order, action);

    if (
      action === "cancel" &&
      user.role === "CUSTOMER" &&
      order.status !== "PLACED"
    ) {
      throw new ApiError(
        409,
        "INVALID_STATE_TRANSITION",
        "Customers can only cancel orders while in PLACED status"
      );
    }

    const allowedTargets = ORDER_TRANSITIONS[order.status];
    if (!allowedTargets.includes(config.targetStatus)) {
      throw new ApiError(
        409,
        "INVALID_STATE_TRANSITION",
        `Cannot transition order from ${order.status} to ${config.targetStatus}`
      );
    }

    if (action === "accept" && order.paymentStatus !== "PAID") {
      throw new ApiError(
        409,
        "ORDER_NOT_PAID",
        "Order must be paid before the restaurant can accept it"
      );
    }

    if (options.version !== undefined && order.version !== options.version) {
      throw new ApiError(
        409,
        "VERSION_CONFLICT",
        `Order version conflict: expected ${options.version}, current is ${order.version}`
      );
    }

    const now = new Date();
    const updateData = {
      status: config.targetStatus,
      version: { increment: 1 },
      [config.timestampField]: now,
    };

    if (action === "cancel" && options.reason !== undefined) {
      updateData.cancelReason = options.reason;
    }

    const updated = await atomicUpdateOrderStatus(
      {
        id: order.id,
        currentStatus: order.status,
        expectedVersion: options.version,
        data: updateData,
      },
      tx
    );

    if (updated.count === 0) {
      throw new ApiError(
        409,
        "VERSION_CONFLICT",
        "Order was modified concurrently by another request"
      );
    }

    if ((action === "deliver" || action === "cancel") && order.riderId) {
      await decrementRiderActiveOrders(order.riderId, tx);
    }

    if (action === "cancel") {
      await cancelPendingOffersForOrder(order.id, now, tx);
    }

    await createOrderEvent(
      {
        orderId: order.id,
        eventType: config.eventType,
        fromStatus: order.status,
        toStatus: config.targetStatus,
        actorId: user.id,
        ...(action === "cancel" && options.reason !== undefined
          ? { metadata: { reason: options.reason } }
          : {}),
      },
      tx
    );

    const refreshed = await findOrderByIdWithSummaryOrThrow(order.id, tx);

    return formatOrderResponse(serializeOrder(refreshed));
  });

  if (action === "ready") {
    try {
      await enqueueOrderDispatch(response.id, 0, 0);
    } catch (err) {
      console.error(
        `[orders] failed to enqueue dispatch for order ${response.id}:`,
        err.message
      );
    }
  }

  return response;
}

export const createOrder = asyncHandler(async (req, res) => {
  if (!req.user) {
    throw new ApiError(401, "UNAUTHORIZED", "Authentication required");
  }

  const input = validateBody(createOrderSchema, req.body);
  const idempotencyKey = normalizeIdempotencyKey(req.header("Idempotency-Key"));
  const requestHash = computeRequestHash(input);

  if (idempotencyKey) {
    const existing = await replayOrConflict(
      idempotencyKey,
      req.user.id,
      requestHash
    );
    if (existing) {
      res.setHeader("Idempotency-Replayed", "true");
      res.status(existing.statusCode).json(existing.body);
      return;
    }
  }

  const restaurant = await findRestaurantById(input.restaurantId);

  if (!restaurant) {
    throw new ApiError(404, "RESTAURANT_NOT_FOUND", "Restaurant not found");
  }

  const totalString = formatCents(computeTotalCents(input.items));

  try {
    const result = await prisma.$transaction(async (tx) => {
      const createdOrder = await createOrderRecord(
        {
          customerId: req.user.id,
          restaurantId: restaurant.id,
          status: "PLACED",
          paymentStatus: "PENDING",
          dispatchStatus: "UNASSIGNED",
          items: input.items,
          total: totalString,
          pickupLat: restaurant.lat,
          pickupLng: restaurant.lng,
          dropoffLat: input.dropoffLat,
          dropoffLng: input.dropoffLng,
          version: 1,
        },
        tx
      );

      await createOrderEvent(
        {
          orderId: createdOrder.id,
          eventType: "ORDER_PLACED",
          toStatus: "PLACED",
          actorId: req.user.id,
          metadata: {
            total: totalString,
            itemCount: input.items.length,
          },
        },
        tx
      );

      const responseBody = formatOrderResponse(serializeOrder(createdOrder));

      if (idempotencyKey) {
        await createIdempotencyKey(
          {
            key: idempotencyKey,
            userId: req.user.id,
            requestHash,
            orderId: createdOrder.id,
            responseStatus: 201,
            responseBody,
            expiresAt: new Date(Date.now() + IDEMPOTENCY_TTL_MS),
          },
          tx
        );
      }

      return { statusCode: 201, body: responseBody };
    });

    res.status(result.statusCode).json(result.body);
  } catch (err) {
    if (
      idempotencyKey &&
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    ) {
      const existing = await replayOrConflict(
        idempotencyKey,
        req.user.id,
        requestHash
      );
      if (existing) {
        res.setHeader("Idempotency-Replayed", "true");
        res.status(existing.statusCode).json(existing.body);
        return;
      }
    }
    throw err;
  }
});

export const listOrders = asyncHandler(async (req, res) => {
  if (!req.user) {
    throw new ApiError(401, "UNAUTHORIZED", "Authentication required");
  }

  const query = validateQuery(listOrdersQuerySchema, req.query);
  const where = {};

  if (req.user.role === "CUSTOMER") {
    where.customerId = req.user.id;
  } else if (req.user.role === "RESTAURANT") {
    where.restaurantId = req.user.id;
  } else if (req.user.role === "RIDER") {
    where.riderId = req.user.id;
  }

  if (query.status !== undefined) {
    where.status = query.status;
  }

  const [orders, total] = await listOrderRecords({
    where,
    limit: query.limit,
    offset: query.offset,
  });

  res.status(200).json({
    orders: orders.map((order) => serializeOrder(order)),
    pagination: {
      total,
      limit: query.limit,
      offset: query.offset,
    },
  });
});

export const getOrderById = asyncHandler(async (req, res) => {
  if (!req.user) {
    throw new ApiError(401, "UNAUTHORIZED", "Authentication required");
  }

  const { id } = validateParams(
    orderIdParamSchema,
    req.params,
    "Invalid order ID"
  );

  const order = await findOrderByIdWithDetails(id);

  if (!order) {
    throw new ApiError(404, "ORDER_NOT_FOUND", "Order not found");
  }

  assertOrderOwnership(req.user, order);

  const { orderEvents, ...orderData } = order;
  res.status(200).json(
    formatOrderResponse({
      ...serializeOrder(orderData),
      events: orderEvents,
    })
  );
});

export const getOrderEvents = asyncHandler(async (req, res) => {
  if (!req.user) {
    throw new ApiError(401, "UNAUTHORIZED", "Authentication required");
  }

  const { id } = validateParams(
    orderIdParamSchema,
    req.params,
    "Invalid order ID"
  );

  const order = await findOrderOwnershipById(id);

  if (!order) {
    throw new ApiError(404, "ORDER_NOT_FOUND", "Order not found");
  }

  assertOrderOwnership(req.user, order);

  const events = await listOrderEventRecords(id);

  res.status(200).json({ events });
});

function createTransitionHandler(action, bodySchema = transitionBodySchema) {
  return asyncHandler(async (req, res) => {
    if (!req.user) {
      throw new ApiError(401, "UNAUTHORIZED", "Authentication required");
    }
    const { id } = validateParams(
      orderIdParamSchema,
      req.params,
      "Invalid order ID"
    );
    const body = validateBody(bodySchema, req.body);
    const result = await transitionOrder(req.user, id, action, body);
    res.status(200).json(result);
  });
}

const STATUS_TO_ACTION = {
  ACCEPTED: "accept",
  READY: "ready",
  PICKED_UP: "pickup",
  DELIVERED: "deliver",
  CANCELLED: "cancel",
};

export const updateOrderStatus = asyncHandler(async (req, res) => {
  if (!req.user) {
    throw new ApiError(401, "UNAUTHORIZED", "Authentication required");
  }
  const { id } = validateParams(
    orderIdParamSchema,
    req.params,
    "Invalid order ID"
  );
  const body = validateBody(updateOrderStatusSchema, req.body);
  const action = STATUS_TO_ACTION[body.status];
  const result = await transitionOrder(req.user, id, action, {
    version: body.version,
    reason: body.reason,
  });
  res.status(200).json(result);
});

export const acceptOrder = createTransitionHandler("accept");
export const readyOrder = createTransitionHandler("ready");
export const pickupOrder = createTransitionHandler("pickup");
export const deliverOrder = createTransitionHandler("deliver");
export const cancelOrder = createTransitionHandler("cancel", cancelOrderSchema);
