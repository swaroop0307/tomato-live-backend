import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../shared/asyncHandler';
import { requireAuth, requireRole } from '../../shared/auth.middleware';
import { AppError } from '../../shared/errors';
import { validateBody } from '../../shared/validate';
import {
  cancelOrderSchema,
  createOrderSchema,
  listOrdersQuerySchema,
  orderIdParamSchema,
  transitionBodySchema,
} from './orders.schemas';
import {
  createOrder,
  getOrderById,
  getOrderEvents,
  listOrders,
  transitionOrder,
} from './orders.service';

function parseOrThrow<T>(schema: z.ZodType<T>, data: unknown, message: string): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new AppError(400, 'VALIDATION_ERROR', message, z.flattenError(result.error));
  }
  return result.data;
}

export const ordersRouter = Router();

ordersRouter.use(requireAuth);

ordersRouter.post(
  '/',
  requireRole('CUSTOMER'),
  asyncHandler(async (req, res) => {
    if (!req.user) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    }
    const input = validateBody(createOrderSchema, req.body);
    const idempotencyKey = req.header('Idempotency-Key');
    const result = await createOrder(req.user.id, input, idempotencyKey);

    if (result.replayed) {
      res.setHeader('Idempotency-Replayed', 'true');
    }

    res.status(result.statusCode).json(result.body);
  }),
);

ordersRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    if (!req.user) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    }
    const query = parseOrThrow(listOrdersQuerySchema, req.query, 'Invalid query parameters');
    const result = await listOrders(req.user, query);
    res.status(200).json(result);
  }),
);

ordersRouter.get(
  '/:id',
  asyncHandler(async (req, res) => {
    if (!req.user) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    }
    const { id } = parseOrThrow(orderIdParamSchema, req.params, 'Invalid order ID');
    const result = await getOrderById(req.user, id);
    res.status(200).json(result);
  }),
);

ordersRouter.get(
  '/:id/events',
  asyncHandler(async (req, res) => {
    if (!req.user) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    }
    const { id } = parseOrThrow(orderIdParamSchema, req.params, 'Invalid order ID');
    const result = await getOrderEvents(req.user, id);
    res.status(200).json(result);
  }),
);

ordersRouter.post(
  '/:id/accept',
  requireRole('RESTAURANT', 'ADMIN'),
  asyncHandler(async (req, res) => {
    if (!req.user) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    }
    const { id } = parseOrThrow(orderIdParamSchema, req.params, 'Invalid order ID');
    const body = validateBody(transitionBodySchema, req.body);
    const result = await transitionOrder(req.user, id, 'accept', body);
    res.status(200).json(result);
  }),
);

ordersRouter.post(
  '/:id/ready',
  requireRole('RESTAURANT', 'ADMIN'),
  asyncHandler(async (req, res) => {
    if (!req.user) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    }
    const { id } = parseOrThrow(orderIdParamSchema, req.params, 'Invalid order ID');
    const body = validateBody(transitionBodySchema, req.body);
    const result = await transitionOrder(req.user, id, 'ready', body);
    res.status(200).json(result);
  }),
);

ordersRouter.post(
  '/:id/pickup',
  requireRole('RIDER', 'ADMIN'),
  asyncHandler(async (req, res) => {
    if (!req.user) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    }
    const { id } = parseOrThrow(orderIdParamSchema, req.params, 'Invalid order ID');
    const body = validateBody(transitionBodySchema, req.body);
    const result = await transitionOrder(req.user, id, 'pickup', body);
    res.status(200).json(result);
  }),
);

ordersRouter.post(
  '/:id/deliver',
  requireRole('RIDER', 'ADMIN'),
  asyncHandler(async (req, res) => {
    if (!req.user) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    }
    const { id } = parseOrThrow(orderIdParamSchema, req.params, 'Invalid order ID');
    const body = validateBody(transitionBodySchema, req.body);
    const result = await transitionOrder(req.user, id, 'deliver', body);
    res.status(200).json(result);
  }),
);

ordersRouter.post(
  '/:id/cancel',
  requireRole('CUSTOMER', 'RESTAURANT', 'ADMIN'),
  asyncHandler(async (req, res) => {
    if (!req.user) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    }
    const { id } = parseOrThrow(orderIdParamSchema, req.params, 'Invalid order ID');
    const body = validateBody(cancelOrderSchema, req.body);
    const result = await transitionOrder(req.user, id, 'cancel', body);
    res.status(200).json(result);
  }),
);
