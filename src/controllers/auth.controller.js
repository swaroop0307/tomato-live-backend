import pkg from "@prisma/client";
import { prisma } from "../db/index.js";
import { createRestaurant } from "../models/restaurant.model.js";
import { createRider } from "../models/rider.model.js";
import {
  createUser,
  findUserByEmailWithPassword,
  findUserById,
} from "../models/user.model.js";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { signToken } from "../utils/jwt.js";
import { hashPassword, verifyPassword } from "../utils/password.js";
import { loginSchema, registerSchema } from "../utils/schemas.js";
import { validateBody } from "../utils/validate.js";

const { Prisma } = pkg;

export const register = asyncHandler(async (req, res) => {
  const input = validateBody(registerSchema, req.body);
  const email = input.email.trim().toLowerCase();

  if (input.role === "ADMIN") {
    throw new ApiError(403, "FORBIDDEN", "Cannot self-register as ADMIN");
  }

  if (
    input.role === "RESTAURANT" &&
    (input.lat === undefined || input.lng === undefined)
  ) {
    throw new ApiError(
      400,
      "VALIDATION_ERROR",
      "lat and lng are required when registering as RESTAURANT"
    );
  }

  const passwordHash = await hashPassword(input.password);

  try {
    const user = await prisma.$transaction(async (tx) => {
      const createdUser = await createUser(
        {
          email,
          passwordHash,
          name: input.name,
          role: input.role,
        },
        tx
      );

      if (input.role === "RESTAURANT") {
        const restaurant = await createRestaurant(
          {
            id: createdUser.id,
            name: createdUser.name,
            lat: input.lat,
            lng: input.lng,
          },
          tx
        );
        return { ...createdUser, restaurant, rider: null };
      }

      if (input.role === "RIDER") {
        const rider = await createRider(
          {
            id: createdUser.id,
            capacity: input.capacity ?? 2,
            lastLat: input.lat ?? null,
            lastLng: input.lng ?? null,
          },
          tx
        );
        return { ...createdUser, restaurant: null, rider };
      }

      return { ...createdUser, restaurant: null, rider: null };
    });

    const token = signToken({
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
    });

    res.status(201).json({ user, token });
  } catch (err) {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    ) {
      throw new ApiError(
        409,
        "EMAIL_ALREADY_EXISTS",
        "An account with this email already exists"
      );
    }
    throw err;
  }
});

export const login = asyncHandler(async (req, res) => {
  const input = validateBody(loginSchema, req.body);
  const email = input.email.trim().toLowerCase();

  const userRecord = await findUserByEmailWithPassword(email);

  if (!userRecord) {
    throw new ApiError(401, "INVALID_CREDENTIALS", "Invalid email or password");
  }

  const isPasswordValid = await verifyPassword(
    input.password,
    userRecord.passwordHash
  );
  if (!isPasswordValid) {
    throw new ApiError(401, "INVALID_CREDENTIALS", "Invalid email or password");
  }

  const { passwordHash: _passwordHash, ...user } = userRecord;

  const token = signToken({
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
  });

  res.status(200).json({ user, token });
});

export const getMe = asyncHandler(async (req, res) => {
  if (!req.user) {
    throw new ApiError(401, "UNAUTHORIZED", "Authentication required");
  }

  const user = await findUserById(req.user.id);

  if (!user) {
    throw new ApiError(404, "NOT_FOUND", "User not found");
  }

  res.status(200).json({ user });
});
