import { Prisma, type Role } from '@prisma/client';
import bcrypt from 'bcryptjs';
import { prisma } from '../../config/db';
import { signToken } from '../../shared/auth.middleware';
import { AppError } from '../../shared/errors';

const BCRYPT_SALT_ROUNDS = 10;

const safeUserSelect = {
  id: true,
  email: true,
  name: true,
  role: true,
  createdAt: true,
  restaurant: {
    select: {
      id: true,
      name: true,
      lat: true,
      lng: true,
      createdAt: true,
    },
  },
  rider: {
    select: {
      id: true,
      capacity: true,
      activeOrdersCount: true,
      lastLat: true,
      lastLng: true,
      lastSeenAt: true,
      createdAt: true,
    },
  },
} satisfies Prisma.UserSelect;

export interface RegisterInput {
  email: string;
  password: string;
  name: string;
  role: Role;
  lat?: number;
  lng?: number;
  capacity?: number;
}

export interface LoginInput {
  email: string;
  password: string;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, BCRYPT_SALT_ROUNDS);
}

export async function verifyPassword(password: string, passwordHash: string): Promise<boolean> {
  return bcrypt.compare(password, passwordHash);
}

export async function register(input: RegisterInput) {
  const email = normalizeEmail(input.email);

  if (input.role === 'ADMIN') {
    throw new AppError(403, 'FORBIDDEN', 'Cannot self-register as ADMIN');
  }

  if (input.role === 'RESTAURANT' && (input.lat === undefined || input.lng === undefined)) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'lat and lng are required when registering as RESTAURANT',
    );
  }

  const passwordHash = await hashPassword(input.password);

  try {
    const user = await prisma.$transaction(async (tx) => {
      const createdUser = await tx.user.create({
        data: {
          email,
          passwordHash,
          name: input.name,
          role: input.role,
        },
        select: {
          id: true,
          email: true,
          name: true,
          role: true,
          createdAt: true,
        },
      });

      if (input.role === 'RESTAURANT') {
        const restaurant = await tx.restaurant.create({
          data: {
            id: createdUser.id,
            name: createdUser.name,
            lat: input.lat!,
            lng: input.lng!,
          },
          select: {
            id: true,
            name: true,
            lat: true,
            lng: true,
            createdAt: true,
          },
        });
        return { ...createdUser, restaurant, rider: null };
      }

      if (input.role === 'RIDER') {
        const rider = await tx.rider.create({
          data: {
            id: createdUser.id,
            capacity: input.capacity ?? 2,
            lastLat: input.lat ?? null,
            lastLng: input.lng ?? null,
          },
          select: {
            id: true,
            capacity: true,
            activeOrdersCount: true,
            lastLat: true,
            lastLng: true,
            lastSeenAt: true,
            createdAt: true,
          },
        });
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

    return { user, token };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw new AppError(409, 'EMAIL_ALREADY_EXISTS', 'An account with this email already exists');
    }
    throw err;
  }
}

export async function login(input: LoginInput) {
  const email = normalizeEmail(input.email);

  const userRecord = await prisma.user.findUnique({
    where: { email },
    select: {
      ...safeUserSelect,
      passwordHash: true,
    },
  });

  if (!userRecord) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }

  const isPasswordValid = await verifyPassword(input.password, userRecord.passwordHash);
  if (!isPasswordValid) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }

  const { passwordHash: _passwordHash, ...user } = userRecord;

  const token = signToken({
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
  });

  return { user, token };
}

export async function getMe(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: safeUserSelect,
  });

  if (!user) {
    throw new AppError(404, 'NOT_FOUND', 'User not found');
  }

  return user;
}
