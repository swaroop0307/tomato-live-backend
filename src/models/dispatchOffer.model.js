import { prisma } from "../db/index.js";

/**
 * DispatchOffer model (`dispatch_offers` table in PostgreSQL via Prisma).
 *
 * Key fields:
 * - id: UUID primary key
 * - orderId (`order_id`): UUID FK -> `orders.id`
 * - riderId (`rider_id`): UUID FK -> `riders.id`
 * - status: OfferStatus enum (`PENDING` | `ACCEPTED` | `EXPIRED` | `REJECTED` | `CANCELLED`)
 * - attemptNumber (`attempt_number`): Int (default 1)
 * - expiresAt (`expires_at`): DateTime
 * - respondedAt (`responded_at`): DateTime?
 * - createdAt (`created_at`): DateTime
 *
 * Relations:
 * - N:1 `order` (Order)
 * - N:1 `rider` (Rider)
 */

export function createDispatchOffer(data, tx = prisma) {
  return tx.dispatchOffer.create({ data });
}

export function findDispatchOfferById(id, tx = prisma) {
  return tx.dispatchOffer.findUnique({
    where: { id },
  });
}

export function findActiveOfferByOrderId(
  orderId,
  now = new Date(),
  tx = prisma
) {
  return tx.dispatchOffer.findFirst({
    where: {
      orderId,
      status: "PENDING",
      expiresAt: { gt: now },
    },
  });
}

export function listActiveOffersForRider(
  riderId,
  now = new Date(),
  tx = prisma
) {
  return tx.dispatchOffer.findMany({
    where: {
      riderId,
      status: "PENDING",
      expiresAt: { gt: now },
    },
    orderBy: { createdAt: "asc" },
  });
}

/**
 * Returns Map<riderId, number> of live (PENDING and not yet expired) offers.
 * Used so dispatch does not hand one rider more offers than they can accept.
 */
export async function countPendingOffersByRiderIds(
  riderIds,
  now = new Date(),
  tx = prisma
) {
  if (riderIds.length === 0) {
    return new Map();
  }
  const rows = await tx.dispatchOffer.groupBy({
    by: ["riderId"],
    where: {
      riderId: { in: riderIds },
      status: "PENDING",
      expiresAt: { gt: now },
    },
    _count: { _all: true },
  });
  return new Map(rows.map((row) => [row.riderId, row._count._all]));
}

export function listOfferedRiderIdsForOrder(orderId, tx = prisma) {
  return tx.dispatchOffer.findMany({
    where: { orderId },
    select: { riderId: true },
  });
}

export function listOrderOfferHistory(orderId, tx = prisma) {
  return tx.dispatchOffer.findMany({
    where: { orderId },
    select: {
      riderId: true,
      status: true,
      respondedAt: true,
      createdAt: true,
    },
    orderBy: { createdAt: "desc" },
  });
}

export function countOffersForOrder(orderId, tx = prisma) {
  return tx.dispatchOffer.count({
    where: { orderId },
  });
}

export function listDispatchOffersByOrder(orderId, tx = prisma) {
  return tx.dispatchOffer.findMany({
    where: { orderId },
    orderBy: { createdAt: "asc" },
  });
}

export function atomicAcceptOffer(
  { id, riderId, now = new Date() },
  tx = prisma
) {
  return tx.dispatchOffer.updateMany({
    where: {
      id,
      riderId,
      status: "PENDING",
      expiresAt: { gt: now },
    },
    data: {
      status: "ACCEPTED",
      respondedAt: now,
    },
  });
}

export function atomicRejectOffer(
  { id, riderId, now = new Date() },
  tx = prisma
) {
  return tx.dispatchOffer.updateMany({
    where: {
      id,
      riderId,
      status: "PENDING",
      expiresAt: { gt: now },
    },
    data: {
      status: "REJECTED",
      respondedAt: now,
    },
  });
}

export function atomicExpireOffer({ id, now = new Date() }, tx = prisma) {
  return tx.dispatchOffer.updateMany({
    where: {
      id,
      status: "PENDING",
    },
    data: {
      status: "EXPIRED",
      respondedAt: now,
    },
  });
}

export function expireOtherActiveOffersForOrder(
  { orderId, excludeOfferId, now = new Date() },
  tx = prisma
) {
  return tx.dispatchOffer.updateMany({
    where: {
      orderId,
      id: { not: excludeOfferId },
      status: "PENDING",
    },
    data: {
      status: "EXPIRED",
      respondedAt: now,
    },
  });
}

export function cancelPendingOffersForOrder(
  orderId,
  respondedAt = new Date(),
  tx = prisma
) {
  return tx.dispatchOffer.updateMany({
    where: {
      orderId,
      status: "PENDING",
    },
    data: {
      status: "CANCELLED",
      respondedAt,
    },
  });
}
