import { prisma } from "../db/index.js";
import { RESTAURANT_SUMMARY_SELECT } from "./restaurant.model.js";
import { RIDER_SUMMARY_SELECT } from "./rider.model.js";

/**
 * Order model (`orders` table in PostgreSQL via Prisma).
 *
 * Key fields:
 * - id: UUID primary key
 * - customerId (`customer_id`), restaurantId (`restaurant_id`), riderId (`rider_id`?)
 * - status: OrderStatus enum (default `PLACED`)
 * - paymentStatus (`payment_status`): PaymentStatus enum (default `PENDING`)
 * - dispatchStatus (`dispatch_status`): DispatchStatus enum (default `UNASSIGNED`)
 * - items: Json, total: Decimal(10, 2)
 * - pickupLat/pickupLng, dropoffLat/dropoffLng: Float
 * - timestamps: placedAt, paidAt, acceptedAt, readyAt, assignedAt, pickedUpAt, deliveredAt, cancelledAt
 * - cancelReason (`cancel_reason`): String?
 * - version: Int (default 1, used for optimistic locking)
 *
 * Relations:
 * - N:1 `customer` (User), `restaurant` (Restaurant), optional `rider` (Rider)
 * - 1:N `idempotencyKeys`, `dispatchOffers`, `paymentEvents`, `orderEvents`
 */

export const ORDER_SUMMARY_INCLUDE = {
  restaurant: {
    select: RESTAURANT_SUMMARY_SELECT,
  },
  rider: {
    select: RIDER_SUMMARY_SELECT,
  },
};

export const ORDER_OWNERSHIP_SELECT = {
  id: true,
  customerId: true,
  restaurantId: true,
  riderId: true,
};

export function createOrder(data, tx = prisma) {
  return tx.order.create({ data });
}

export function findOrderById(id, tx = prisma) {
  return tx.order.findUnique({ where: { id } });
}

export function findOrderOwnershipById(id, tx = prisma) {
  return tx.order.findUnique({
    where: { id },
    select: ORDER_OWNERSHIP_SELECT,
  });
}

export function findOrderByIdWithDetails(id, tx = prisma) {
  return tx.order.findUnique({
    where: { id },
    include: {
      ...ORDER_SUMMARY_INCLUDE,
      orderEvents: {
        orderBy: { createdAt: "asc" },
      },
    },
  });
}

export function findOrderByIdWithSummaryOrThrow(id, tx = prisma) {
  return tx.order.findUniqueOrThrow({
    where: { id },
    include: ORDER_SUMMARY_INCLUDE,
  });
}

export function listOrders({ where, limit, offset }, tx = prisma) {
  return Promise.all([
    tx.order.findMany({
      where,
      include: ORDER_SUMMARY_INCLUDE,
      orderBy: { placedAt: "desc" },
      take: limit,
      skip: offset,
    }),
    tx.order.count({ where }),
  ]);
}

export function atomicUpdateOrderStatus(
  { id, currentStatus, expectedVersion, data },
  tx = prisma
) {
  return tx.order.updateMany({
    where: {
      id,
      status: currentStatus,
      ...(expectedVersion !== undefined ? { version: expectedVersion } : {}),
    },
    data,
  });
}

export function updateOrderPaymentStatus(
  { id, expectedVersion, paymentStatus, paidAt },
  tx = prisma
) {
  return tx.order.updateMany({
    where: {
      id,
      version: expectedVersion,
    },
    data: {
      paymentStatus,
      paidAt,
      version: { increment: 1 },
    },
  });
}
