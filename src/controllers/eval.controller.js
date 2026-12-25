import { randomUUID } from "node:crypto";
import { prisma } from "../db/index.js";
import { upsertRestaurant } from "../models/restaurant.model.js";
import { upsertRider } from "../models/rider.model.js";
import { upsertUser } from "../models/user.model.js";
import { recordRiderLocation } from "../services/location.service.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { signToken } from "../utils/jwt.js";
import { hashPassword } from "../utils/password.js";
import { createActorsSchema } from "../utils/schemas.js";
import { validateBody } from "../utils/validate.js";

async function runPool(items, concurrency, fn) {
  let idx = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (idx < items.length) {
        const current = items[idx];
        idx += 1;
        await fn(current);
      }
    }
  );
  await Promise.all(workers);
}

export const upsertActors = asyncHandler(async (req, res) => {
  const {
    riders: riderCount,
    restaurants: restaurantCount,
    customers: customerCount,
    near,
    rider_capacity: riderCapacity,
  } = validateBody(createActorsSchema, req.body);

  const runId = randomUUID();
  const passwordHash = await hashPassword(randomUUID());
  const now = new Date();

  const riders = [];
  const riderLocations = [];
  const restaurants = [];
  const customers = [];

  await runPool(
    Array.from({ length: riderCount }, (_, i) => i + 1),
    10,
    async (i) => {
      const email = `eval-rider-${runId}-${i}@tomato.test`;
      const name = `Eval Rider ${i}`;
      const user = await upsertUser({
        email,
        create: { email, passwordHash, name, role: "RIDER" },
        update: { name, role: "RIDER" },
      });
      const rider = await upsertRider({
        id: user.id,
        create: {
          id: user.id,
          capacity: riderCapacity,
          lastLat: near.lat,
          lastLng: near.lng,
          lastSeenAt: now,
        },
        update: {
          capacity: riderCapacity,
          lastLat: near.lat,
          lastLng: near.lng,
          lastSeenAt: now,
        },
      });
      if (Number.isFinite(rider.lastLat) && Number.isFinite(rider.lastLng)) {
        riderLocations.push({
          riderId: rider.id,
          lat: rider.lastLat,
          lng: rider.lastLng,
        });
      }
      const token = signToken({
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
      });
      riders.push({ id: user.id, token, capacity: rider.capacity });
    }
  );

  await runPool(
    Array.from({ length: restaurantCount }, (_, i) => i + 1),
    10,
    async (i) => {
      const email = `eval-restaurant-${runId}-${i}@tomato.test`;
      const name = `Eval Restaurant ${i}`;
      const user = await upsertUser({
        email,
        create: { email, passwordHash, name, role: "RESTAURANT" },
        update: { name, role: "RESTAURANT" },
      });
      await upsertRestaurant({
        id: user.id,
        create: { id: user.id, name, lat: near.lat, lng: near.lng },
        update: { name, lat: near.lat, lng: near.lng },
      });
      const token = signToken({
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
      });
      restaurants.push({ id: user.id, token });
    }
  );

  await runPool(
    Array.from({ length: customerCount }, (_, i) => i + 1),
    10,
    async (i) => {
      const email = `eval-customer-${runId}-${i}@tomato.test`;
      const name = `Eval Customer ${i}`;
      const user = await upsertUser({
        email,
        create: { email, passwordHash, name, role: "CUSTOMER" },
        update: { name, role: "CUSTOMER" },
      });
      const token = signToken({
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
      });
      customers.push({ id: user.id, token });
    }
  );

  if (riderLocations.length > 0) {
    await Promise.all(riderLocations.map((loc) => recordRiderLocation(loc)));
  }

  res.status(201).json({ riders, restaurants, customers });
});
