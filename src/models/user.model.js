import { prisma } from "../db/index.js";
import { RESTAURANT_SELECT } from "./restaurant.model.js";
import { RIDER_SELECT } from "./rider.model.js";

/**
 * User model (`users` table in PostgreSQL via Prisma).
 *
 * Key fields:
 * - id: UUID primary key
 * - email: String, unique
 * - passwordHash (`password_hash`): String (bcrypt hash; excluded from safe selects)
 * - name: String
 * - role: Role enum (`CUSTOMER` | `RESTAURANT` | `RIDER` | `ADMIN`)
 * - createdAt (`created_at`): DateTime
 *
 * Relations:
 * - 1:1 optional `restaurant` (Restaurant)
 * - 1:1 optional `rider` (Rider)
 * - 1:N `orders` (Order)
 * - 1:N `idempotencyKeys` (IdempotencyKey)
 */

export const USER_TOKEN_SELECT = {
  id: true,
  email: true,
  name: true,
  role: true,
};

export const USER_BASE_SELECT = {
  ...USER_TOKEN_SELECT,
  createdAt: true,
};

export const SAFE_USER_SELECT = {
  ...USER_BASE_SELECT,
  restaurant: {
    select: RESTAURANT_SELECT,
  },
  rider: {
    select: RIDER_SELECT,
  },
};

export function findUserByEmailWithPassword(email, tx = prisma) {
  return tx.user.findUnique({
    where: { email },
    select: {
      ...SAFE_USER_SELECT,
      passwordHash: true,
    },
  });
}

export function findUserById(id, tx = prisma) {
  return tx.user.findUnique({
    where: { id },
    select: SAFE_USER_SELECT,
  });
}

export function createUser(data, tx = prisma) {
  return tx.user.create({
    data,
    select: USER_BASE_SELECT,
  });
}

export function upsertUser({ email, create, update }, tx = prisma) {
  return tx.user.upsert({
    where: { email },
    create,
    update,
    select: USER_TOKEN_SELECT,
  });
}
