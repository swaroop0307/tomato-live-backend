import { prisma } from "../db/index.js";

/**
 * Rider model (`riders` table in PostgreSQL via Prisma).
 *
 * Key fields:
 * - id: UUID primary key and FK -> `users.id` (onDelete: Cascade)
 * - capacity: Int (default 2)
 * - activeOrdersCount (`active_orders_count`): Int (default 0)
 * - lastLat (`last_lat`): Float?
 * - lastLng (`last_lng`): Float?
 * - lastSeenAt (`last_seen_at`): DateTime?
 * - createdAt (`created_at`): DateTime
 *
 * Constraints:
 * - DB CHECK constraint enforces `0 <= active_orders_count <= capacity`
 *
 * Relations:
 * - 1:1 `user` (User)
 * - 1:N `orders` (Order)
 * - 1:N `dispatchOffers` (DispatchOffer)
 */

export const RIDER_SUMMARY_SELECT = {
  id: true,
  capacity: true,
  activeOrdersCount: true,
  lastLat: true,
  lastLng: true,
  lastSeenAt: true,
};

export const RIDER_SELECT = {
  ...RIDER_SUMMARY_SELECT,
  createdAt: true,
};

export function findRiderById(id, tx = prisma) {
  return tx.rider.findUnique({
    where: { id },
    select: RIDER_SELECT,
  });
}

export function findRidersByIds(ids, tx = prisma) {
  if (ids.length === 0) {
    return Promise.resolve([]);
  }
  return tx.rider.findMany({
    where: { id: { in: ids } },
    select: RIDER_SELECT,
  });
}

/**
 * Atomically increments active_orders_count only if rider is below capacity.
 * Returns 1 when a slot was reserved, 0 otherwise.
 */
export async function atomicIncrementRiderActiveOrders(riderId, tx = prisma) {
  const affected = await tx.$executeRaw`
    UPDATE riders
    SET active_orders_count = active_orders_count + 1
    WHERE id = ${riderId}::uuid
      AND active_orders_count < capacity
  `;
  return Number(affected);
}

export function createRider(data, tx = prisma) {
  return tx.rider.create({
    data,
    select: RIDER_SELECT,
  });
}

export function upsertRider({ id, create, update }, tx = prisma) {
  return tx.rider.upsert({
    where: { id },
    create,
    update,
    select: RIDER_SELECT,
  });
}

export function decrementRiderActiveOrders(riderId, tx = prisma) {
  return tx.rider.updateMany({
    where: {
      id: riderId,
      activeOrdersCount: { gt: 0 },
    },
    data: {
      activeOrdersCount: { decrement: 1 },
    },
  });
}
