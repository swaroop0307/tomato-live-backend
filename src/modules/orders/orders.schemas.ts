import { z } from 'zod';

const orderStatusSchema = z.enum([
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
]);

export const orderItemSchema = z.object({
  name: z.string().trim().min(1, 'Item name is required'),
  quantity: z.number().int().min(1).max(99),
  unitPrice: z.number().finite().positive('unitPrice must be greater than 0'),
});

export const createOrderSchema = z.object({
  restaurantId: z.uuid('restaurantId must be a valid UUID'),
  items: z.array(orderItemSchema).min(1, 'At least one item is required'),
  dropoffLat: z.number().finite().min(-90).max(90),
  dropoffLng: z.number().finite().min(-180).max(180),
});

export const transitionBodySchema = z
  .object({
    version: z.number().int().positive().optional(),
  })
  .optional()
  .default({});

export const cancelOrderSchema = z
  .object({
    version: z.number().int().positive().optional(),
    reason: z.string().trim().max(500).optional(),
  })
  .optional()
  .default({});

export const listOrdersQuerySchema = z.object({
  status: orderStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

export const orderIdParamSchema = z.object({
  id: z.uuid('Order id must be a valid UUID'),
});

export type CreateOrderInput = z.infer<typeof createOrderSchema>;
export type TransitionBodyInput = z.infer<typeof transitionBodySchema>;
export type CancelOrderInput = z.infer<typeof cancelOrderSchema>;
export type ListOrdersQueryInput = z.infer<typeof listOrdersQuerySchema>;
