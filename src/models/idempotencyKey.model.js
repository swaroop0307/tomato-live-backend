import { prisma } from "../db/index.js";

/**
 * IdempotencyKey model (`idempotency_keys` table in PostgreSQL via Prisma).
 *
 * Key fields:
 * - key: String primary key (`Idempotency-Key` header value)
 * - userId (`user_id`): UUID FK -> `users.id`
 * - requestHash (`request_hash`): String (canonical SHA-256 hex digest)
 * - orderId (`order_id`): UUID? FK -> `orders.id`
 * - responseStatus (`response_status`): Int
 * - responseBody (`response_body`): Json
 * - createdAt (`created_at`): DateTime
 * - expiresAt (`expires_at`): DateTime
 *
 * Relations:
 * - N:1 `user` (User)
 * - N:1 optional `order` (Order)
 */

export function findIdempotencyKey(key, tx = prisma) {
  return tx.idempotencyKey.findUnique({
    where: { key },
  });
}

export function createIdempotencyKey(data, tx = prisma) {
  return tx.idempotencyKey.create({ data });
}
