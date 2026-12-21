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
