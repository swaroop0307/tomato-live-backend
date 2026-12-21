import { prisma } from "../db/index.js";

/**
 * OrderEvent model (`order_events` table in PostgreSQL via Prisma).
 *
 * Key fields:
 * - id: UUID primary key
 * - orderId (`order_id`): UUID FK -> `orders.id`
 * - eventType (`event_type`): String (e.g., `ORDER_PLACED`, `ORDER_ACCEPTED`)
 * - fromStatus (`from_status`): OrderStatus?
 * - toStatus (`to_status`): OrderStatus?
 * - actorId (`actor_id`): String?
 * - metadata: Json?
 * - createdAt (`created_at`): DateTime
 *
 * Indexes:
 * - `@@index([orderId, createdAt])` for chronological order audit timelines
 *
 * Relations:
 * - N:1 `order` (Order)
 */

export function createOrderEvent(data, tx = prisma) {
  return tx.orderEvent.create({ data });
}

export function listOrderEvents(orderId, tx = prisma) {
  return tx.orderEvent.findMany({
    where: { orderId },
    orderBy: { createdAt: "asc" },
  });
}
