import { prisma } from "../db/index.js";

/**
 * Restaurant model (`restaurants` table in PostgreSQL via Prisma).
 *
 * Key fields:
 * - id: UUID primary key and FK -> `users.id` (onDelete: Cascade)
 * - name: String
 * - lat: Float
 * - lng: Float
 * - createdAt (`created_at`): DateTime
 *
 * Relations:
 * - 1:1 `user` (User)
 * - 1:N `orders` (Order)
 */

export const RESTAURANT_SUMMARY_SELECT = {
  id: true,
  name: true,
  lat: true,
  lng: true,
};

export const RESTAURANT_SELECT = {
  ...RESTAURANT_SUMMARY_SELECT,
  createdAt: true,
};

export function findRestaurantById(id, tx = prisma) {
  return tx.restaurant.findUnique({
    where: { id },
    select: RESTAURANT_SUMMARY_SELECT,
  });
}

export function createRestaurant(data, tx = prisma) {
  return tx.restaurant.create({
    data,
    select: RESTAURANT_SELECT,
  });
}

export function upsertRestaurant({ id, create, update }, tx = prisma) {
  return tx.restaurant.upsert({
    where: { id },
    create,
    update,
    select: RESTAURANT_SELECT,
  });
}
