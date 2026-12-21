import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../config/db';
import { asyncHandler } from '../../shared/asyncHandler';
import { signToken } from '../../shared/auth.middleware';
import { validateBody } from '../../shared/validate';
import { hashPassword, normalizeEmail } from '../auth/auth.service';

const roleSchema = z.enum(['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN']);

const actorSchema = z
  .object({
    email: z.string().trim().toLowerCase().email('Valid email is required'),
    password: z.string().min(1, 'Password cannot be empty').optional(),
    name: z.string().trim().min(1, 'Name cannot be empty').optional(),
    role: roleSchema,
    lat: z.number().finite().min(-90).max(90).optional(),
    lng: z.number().finite().min(-180).max(180).optional(),
    capacity: z.number().int().min(1).max(20).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.role === 'RESTAURANT') {
      if (data.lat === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['lat'],
          message: 'lat is required when role is RESTAURANT',
        });
      }
      if (data.lng === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['lng'],
          message: 'lng is required when role is RESTAURANT',
        });
      }
    }
  });

const createActorsSchema = z.object({
  actors: z.array(actorSchema).min(1, 'At least one actor is required'),
});

export const evalRouter = Router();

evalRouter.post(
  '/actors',
  asyncHandler(async (req, res) => {
    const { actors } = validateBody(createActorsSchema, req.body);

    const prepared = await Promise.all(
      actors.map(async (actor) => {
        const email = normalizeEmail(actor.email);
        const createPasswordHash = await hashPassword(actor.password ?? randomUUID());
        const updatePasswordHash = actor.password ? createPasswordHash : undefined;
        return { actor, email, createPasswordHash, updatePasswordHash };
      }),
    );

    const upsertedActors = await prisma.$transaction(async (tx) => {
      const results: Array<{
        id: string;
        email: string;
        name: string;
        role: typeof actors[number]['role'];
        token: string;
        restaurant?: {
          id: string;
          name: string;
          lat: number;
          lng: number;
          createdAt: Date;
        };
        rider?: {
          id: string;
          capacity: number;
          activeOrdersCount: number;
          lastLat: number | null;
          lastLng: number | null;
          lastSeenAt: Date | null;
          createdAt: Date;
        };
      }> = [];

      for (const { actor, email, createPasswordHash, updatePasswordHash } of prepared) {
        const defaultName = actor.name ?? email.split('@')[0];

        const user = await tx.user.upsert({
          where: { email },
          create: {
            email,
            passwordHash: createPasswordHash,
            name: defaultName,
            role: actor.role,
          },
          update: {
            role: actor.role,
            ...(actor.name !== undefined ? { name: actor.name } : {}),
            ...(updatePasswordHash !== undefined ? { passwordHash: updatePasswordHash } : {}),
          },
          select: {
            id: true,
            email: true,
            name: true,
            role: true,
          },
        });

        const token = signToken({
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
        });

        if (actor.role === 'RESTAURANT') {
          const restaurant = await tx.restaurant.upsert({
            where: { id: user.id },
            create: {
              id: user.id,
              name: user.name,
              lat: actor.lat!,
              lng: actor.lng!,
            },
            update: {
              name: user.name,
              lat: actor.lat!,
              lng: actor.lng!,
            },
            select: {
              id: true,
              name: true,
              lat: true,
              lng: true,
              createdAt: true,
            },
          });

          results.push({ ...user, token, restaurant });
          continue;
        }

        if (actor.role === 'RIDER') {
          const rider = await tx.rider.upsert({
            where: { id: user.id },
            create: {
              id: user.id,
              capacity: actor.capacity ?? 2,
              lastLat: actor.lat ?? null,
              lastLng: actor.lng ?? null,
            },
            update: {
              ...(actor.capacity !== undefined ? { capacity: actor.capacity } : {}),
              ...(actor.lat !== undefined ? { lastLat: actor.lat } : {}),
              ...(actor.lng !== undefined ? { lastLng: actor.lng } : {}),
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

          results.push({ ...user, token, rider });
          continue;
        }

        results.push({ ...user, token });
      }

      return results;
    });

    res.status(201).json({ actors: upsertedActors });
  }),
);
