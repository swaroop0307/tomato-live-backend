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

export const upsertActors = asyncHandler(async (req, res) => {
  const {
    riders: riderCount,
    restaurants: restaurantCount,
    customers: customerCount,
    near,
    rider_capacity: riderCapacity,
  } = validateBody(createActorsSchema, req.body);

  const runId = randomUUID();
  // Hash a single shared random password outside the transaction so seeding stays fast.
  const passwordHash = await hashPassword(randomUUID());
  const now = new Date();

  const { created, riderLocations } = await prisma.$transaction(async (tx) => {
    const riders = [];
    const locations = [];
    for (let i = 1; i <= riderCount; i += 1) {
      const email = `eval-rider-${runId}-${i}@tomato.test`;
      const name = `Eval Rider ${i}`;
      const user = await upsertUser(
        {
          email,
          create: { email, passwordHash, name, role: "RIDER" },
          update: { name, role: "RIDER" },
        },
        tx
      );
      const rider = await upsertRider(
        {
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
        },
        tx
      );
      if (Number.isFinite(rider.lastLat) && Number.isFinite(rider.lastLng)) {
        locations.push({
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

    const restaurants = [];
    for (let i = 1; i <= restaurantCount; i += 1) {
      const email = `eval-restaurant-${runId}-${i}@tomato.test`;
      const name = `Eval Restaurant ${i}`;
      const user = await upsertUser(
        {
          email,
          create: { email, passwordHash, name, role: "RESTAURANT" },
          update: { name, role: "RESTAURANT" },
        },
        tx
      );
      await upsertRestaurant(
        {
          id: user.id,
          create: { id: user.id, name, lat: near.lat, lng: near.lng },
          update: { name, lat: near.lat, lng: near.lng },
        },
        tx
      );
      const token = signToken({
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
      });
      restaurants.push({ id: user.id, token });
    }

    const customers = [];
    for (let i = 1; i <= customerCount; i += 1) {
      const email = `eval-customer-${runId}-${i}@tomato.test`;
      const name = `Eval Customer ${i}`;
      const user = await upsertUser(
        {
          email,
          create: { email, passwordHash, name, role: "CUSTOMER" },
          update: { name, role: "CUSTOMER" },
        },
        tx
      );
      const token = signToken({
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
      });
      customers.push({ id: user.id, token });
    }

    return {
      created: { riders, restaurants, customers },
      riderLocations: locations,
    };
  });

  if (riderLocations.length > 0) {
    await Promise.all(riderLocations.map((loc) => recordRiderLocation(loc)));
  }

  res.status(201).json(created);
});
