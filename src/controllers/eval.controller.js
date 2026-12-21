import { randomUUID } from "node:crypto";
import { prisma } from "../db/index.js";
import { upsertRestaurant } from "../models/restaurant.model.js";
import { upsertRider } from "../models/rider.model.js";
import { upsertUser } from "../models/user.model.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { signToken } from "../utils/jwt.js";
import { hashPassword } from "../utils/password.js";
import { createActorsSchema } from "../utils/schemas.js";
import { validateBody } from "../utils/validate.js";

export const upsertActors = asyncHandler(async (req, res) => {
  const { actors } = validateBody(createActorsSchema, req.body);

  // Pre-hash passwords outside the transaction to avoid DB timeout delays.
  const prepared = await Promise.all(
    actors.map(async (actor) => {
      const email = actor.email.trim().toLowerCase();
      const createPasswordHash = await hashPassword(
        actor.password ?? randomUUID()
      );
      const updatePasswordHash = actor.password
        ? createPasswordHash
        : undefined;
      return { actor, email, createPasswordHash, updatePasswordHash };
    })
  );

  const upsertedActors = await prisma.$transaction(async (tx) => {
    const results = [];

    for (const {
      actor,
      email,
      createPasswordHash,
      updatePasswordHash,
    } of prepared) {
      const defaultName = actor.name ?? email.split("@")[0];

      const user = await upsertUser(
        {
          email,
          create: {
            email,
            passwordHash: createPasswordHash,
            name: defaultName,
            role: actor.role,
          },
          update: {
            role: actor.role,
            ...(actor.name !== undefined ? { name: actor.name } : {}),
            ...(updatePasswordHash !== undefined
              ? { passwordHash: updatePasswordHash }
              : {}),
          },
        },
        tx
      );

      const token = signToken({
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
      });

      if (actor.role === "RESTAURANT") {
        const restaurant = await upsertRestaurant(
          {
            id: user.id,
            create: {
              id: user.id,
              name: user.name,
              lat: actor.lat,
              lng: actor.lng,
            },
            update: {
              name: user.name,
              lat: actor.lat,
              lng: actor.lng,
            },
          },
          tx
        );

        results.push({ ...user, token, restaurant });
        continue;
      }

      if (actor.role === "RIDER") {
        const rider = await upsertRider(
          {
            id: user.id,
            create: {
              id: user.id,
              capacity: actor.capacity ?? 2,
              lastLat: actor.lat ?? null,
              lastLng: actor.lng ?? null,
            },
            update: {
              ...(actor.capacity !== undefined
                ? { capacity: actor.capacity }
                : {}),
              ...(actor.lat !== undefined ? { lastLat: actor.lat } : {}),
              ...(actor.lng !== undefined ? { lastLng: actor.lng } : {}),
            },
          },
          tx
        );

        results.push({ ...user, token, rider });
        continue;
      }

      results.push({ ...user, token });
    }

    return results;
  });

  res.status(201).json({ actors: upsertedActors });
});
