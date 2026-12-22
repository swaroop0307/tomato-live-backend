import { prisma } from "../db/index.js";

/**
 * PaymentEvent model (`payment_events` table in PostgreSQL via Prisma).
 *
 * Key fields:
 * - eventId (`event_id`): String primary key (webhook idempotency key)
 * - orderId (`order_id`): UUID FK -> `orders.id`
 * - eventType (`event_type`): String
 * - amount: Decimal(10, 2)
 * - rawPayload (`raw_payload`): Json
 * - processedAt (`processed_at`): DateTime
 *
 * Relations:
 * - N:1 `order` (Order)
 */

export function findPaymentEventById(eventId, tx = prisma) {
  return tx.paymentEvent.findUnique({
    where: { eventId },
  });
}

export function createPaymentEvent(data, tx = prisma) {
  return tx.paymentEvent.create({ data });
}

export function listPaymentEventsByOrderId(orderId, tx = prisma) {
  return tx.paymentEvent.findMany({
    where: { orderId },
    orderBy: { processedAt: "asc" },
  });
}
