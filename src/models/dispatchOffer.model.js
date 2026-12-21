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

export function listDispatchOffersByOrder(orderId, tx = prisma) {
  return tx.dispatchOffer.findMany({
    where: { orderId },
    orderBy: { createdAt: "asc" },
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
