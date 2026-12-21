import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../shared/asyncHandler';
import { requireAuth } from '../../shared/auth.middleware';
import { AppError } from '../../shared/errors';
import { validateBody } from '../../shared/validate';
import { getMe, login, register } from './auth.service';

const roleSchema = z.enum(['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN']);

const registerSchema = z
  .object({
    email: z.string().trim().toLowerCase().email('Valid email is required'),
    password: z.string().min(6, 'Password must be at least 6 characters'),
    name: z.string().trim().min(1, 'Name is required'),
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

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email('Valid email is required'),
  password: z.string().min(1, 'Password is required'),
});

export const authRouter = Router();

authRouter.post(
  '/register',
  asyncHandler(async (req, res) => {
    const input = validateBody(registerSchema, req.body);
    const result = await register(input);
    res.status(201).json(result);
  }),
);

authRouter.post(
  '/login',
  asyncHandler(async (req, res) => {
    const input = validateBody(loginSchema, req.body);
    const result = await login(input);
    res.status(200).json(result);
  }),
);

authRouter.get(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    if (!req.user) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    }
    const user = await getMe(req.user.id);
    res.status(200).json({ user });
  }),
);
