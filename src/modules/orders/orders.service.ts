import { createHash } from 'node:crypto';
import { Prisma, type OrderStatus } from '@prisma/client';
import { prisma } from '../../config/db';
import { AppError } from '../../shared/errors';
import type { AuthUser } from '../../types/express';
import { ALLOWED_ORDER_TRANSITIONS, serializeOrder } from './orders.constants';
import type { CreateOrderInput, ListOrdersQueryInput } from './orders.schemas';

const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

const orderSummaryInclude = {
  restaurant: {
    select: {
      id: true,
      name: true,
      lat: true,
      lng: true,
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
    },
  },
} satisfies Prisma.OrderInclude;

export type OrderTransitionAction = 'accept' | 'ready' | 'pickup' | 'deliver' | 'cancel';

interface TransitionConfig {
  targetStatus: OrderStatus;
  eventType: string;
  timestampField: 'acceptedAt' | 'readyAt' | 'pickedUpAt' | 'deliveredAt' | 'cancelledAt';
}

const TRANSITION_CONFIG: Record<OrderTransitionAction, TransitionConfig> = {
  accept: {
    targetStatus: 'ACCEPTED',
    eventType: 'ORDER_ACCEPTED',
    timestampField: 'acceptedAt',
  },
  ready: {
    targetStatus: 'READY',
    eventType: 'ORDER_READY',
    timestampField: 'readyAt',
  },
  pickup: {
    targetStatus: 'PICKED_UP',
    eventType: 'ORDER_PICKED_UP',
    timestampField: 'pickedUpAt',
  },
  deliver: {
    targetStatus: 'DELIVERED',
    eventType: 'ORDER_DELIVERED',
    timestampField: 'deliveredAt',
  },
  cancel: {
    targetStatus: 'CANCELLED',
    eventType: 'ORDER_CANCELLED',
    timestampField: 'cancelledAt',
  },
};

export function computeTotalCents(items: CreateOrderInput['items']): number {
  return items.reduce((sum, item) => sum + Math.round(item.unitPrice * 100) * item.quantity, 0);
}

function formatCents(totalCents: number): string {
  return (totalCents / 100).toFixed(2);
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      if (record[key] !== undefined) {
        sorted[key] = canonicalizeValue(record[key]);
      }
    }
    return sorted;
  }
  return value;
}

export function computeRequestHash(payload: unknown): string {
  const canonicalJson = JSON.stringify(canonicalizeValue(payload));
  return createHash('sha256').update(canonicalJson).digest('hex');
}

function normalizeIdempotencyKey(rawKey?: string): string | undefined {
  if (rawKey === undefined) {
    return undefined;
  }
  const trimmed = rawKey.trim();
  if (!trimmed) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Idempotency-Key header cannot be blank');
  }
  if (trimmed.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      `Idempotency-Key must be at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`,
    );
  }
  return trimmed;
}

function assertOrderOwnership(
  user: AuthUser,
  order: { customerId: string; restaurantId: string; riderId: string | null },
): void {
  if (user.role === 'ADMIN') {
    return;
  }
  if (user.role === 'CUSTOMER' && order.customerId === user.id) {
    return;
  }
  if (user.role === 'RESTAURANT' && order.restaurantId === user.id) {
    return;
  }
  if (user.role === 'RIDER' && order.riderId === user.id) {
    return;
  }
  throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
}

function assertTransitionRoleOwnership(
  user: AuthUser,
  order: { customerId: string; restaurantId: string; riderId: string | null },
  action: OrderTransitionAction,
): void {
  if (user.role === 'ADMIN') {
    return;
  }

  if (action === 'accept' || action === 'ready') {
    if (user.role === 'RESTAURANT' && order.restaurantId === user.id) {
      return;
    }
    throw new AppError(403, 'FORBIDDEN', 'Only the owning restaurant or ADMIN can perform this action');
  }

  if (action === 'pickup' || action === 'deliver') {
    if (user.role === 'RIDER' && order.riderId === user.id) {
      return;
    }
    throw new AppError(403, 'FORBIDDEN', 'Only the assigned rider or ADMIN can perform this action');
  }

  if (action === 'cancel') {
    if (user.role === 'CUSTOMER' && order.customerId === user.id) {
      return;
    }
    if (user.role === 'RESTAURANT' && order.restaurantId === user.id) {
      return;
    }
    throw new AppError(403, 'FORBIDDEN', 'You do not have permission to cancel this order');
  }
}

export async function createOrder(
  userId: string,
  input: CreateOrderInput,
  rawIdempotencyKey?: string,
) {
  const idempotencyKey = normalizeIdempotencyKey(rawIdempotencyKey);
  const requestHash = computeRequestHash(input);

  if (idempotencyKey) {
    const existing = await prisma.idempotencyKey.findUnique({
      where: { key: idempotencyKey },
    });
    if (existing) {
      if (existing.userId !== userId || existing.requestHash !== requestHash) {
        throw new AppError(
          409,
          'IDEMPOTENCY_KEY_CONFLICT',
          'Idempotency key was already used with a different user or request payload',
        );
      }
      return {
        statusCode: existing.responseStatus,
        body: existing.responseBody,
        replayed: true,
      };
    }
  }

  const restaurant = await prisma.restaurant.findUnique({
    where: { id: input.restaurantId },
    select: { id: true, name: true, lat: true, lng: true },
  });

  if (!restaurant) {
    throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
  }

  const totalCents = computeTotalCents(input.items);
  const totalString = formatCents(totalCents);

  try {
    const result = await prisma.$transaction(async (tx) => {
      const createdOrder = await tx.order.create({
        data: {
          customerId: userId,
          restaurantId: restaurant.id,
          status: 'PLACED',
          paymentStatus: 'PENDING',
          dispatchStatus: 'UNASSIGNED',
          items: input.items as Prisma.InputJsonValue,
          total: totalString,
          pickupLat: restaurant.lat,
          pickupLng: restaurant.lng,
          dropoffLat: input.dropoffLat,
          dropoffLng: input.dropoffLng,
          version: 1,
        },
      });

      await tx.orderEvent.create({
        data: {
          orderId: createdOrder.id,
          eventType: 'ORDER_PLACED',
          toStatus: 'PLACED',
          actorId: userId,
          metadata: {
            total: totalString,
            itemCount: input.items.length,
          },
        },
      });

      const responseBody = { order: serializeOrder(createdOrder) };

      if (idempotencyKey) {
        await tx.idempotencyKey.create({
          data: {
            key: idempotencyKey,
            userId,
            requestHash,
            orderId: createdOrder.id,
            responseStatus: 201,
            responseBody: responseBody as unknown as Prisma.InputJsonValue,
            expiresAt: new Date(Date.now() + IDEMPOTENCY_TTL_MS),
          },
        });
      }

      return {
        statusCode: 201,
        body: responseBody,
        replayed: false,
      };
    });

    return result;
  } catch (err) {
    if (
      idempotencyKey &&
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === 'P2002'
    ) {
      const existing = await prisma.idempotencyKey.findUnique({
        where: { key: idempotencyKey },
      });
      if (existing) {
        if (existing.userId !== userId || existing.requestHash !== requestHash) {
          throw new AppError(
            409,
            'IDEMPOTENCY_KEY_CONFLICT',
            'Idempotency key was already used with a different user or request payload',
          );
        }
        return {
          statusCode: existing.responseStatus,
          body: existing.responseBody,
          replayed: true,
        };
      }
    }
    throw err;
  }
}

export async function listOrders(user: AuthUser, query: ListOrdersQueryInput) {
  const where: Prisma.OrderWhereInput = {};

  if (user.role === 'CUSTOMER') {
    where.customerId = user.id;
  } else if (user.role === 'RESTAURANT') {
    where.restaurantId = user.id;
  } else if (user.role === 'RIDER') {
    where.riderId = user.id;
  }

  if (query.status !== undefined) {
    where.status = query.status;
  }

  const [orders, total] = await Promise.all([
    prisma.order.findMany({
      where,
      include: orderSummaryInclude,
      orderBy: { placedAt: 'desc' },
      take: query.limit,
      skip: query.offset,
    }),
    prisma.order.count({ where }),
  ]);

  return {
    orders: orders.map((order) => serializeOrder(order)),
    pagination: {
      total,
      limit: query.limit,
      offset: query.offset,
    },
  };
}

export async function getOrderById(user: AuthUser, orderId: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      ...orderSummaryInclude,
      orderEvents: {
        orderBy: { createdAt: 'asc' },
      },
    },
  });

  if (!order) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }

  assertOrderOwnership(user, order);

  const { orderEvents, ...orderData } = order;
  return {
    order: {
      ...serializeOrder(orderData),
      events: orderEvents,
    },
  };
}

export async function getOrderEvents(user: AuthUser, orderId: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      customerId: true,
      restaurantId: true,
      riderId: true,
    },
  });

  if (!order) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }

  assertOrderOwnership(user, order);

  const events = await prisma.orderEvent.findMany({
    where: { orderId },
    orderBy: { createdAt: 'asc' },
  });

  return { events };
}

export async function transitionOrder(
  user: AuthUser,
  orderId: string,
  action: OrderTransitionAction,
  options: { version?: number; reason?: string } = {},
) {
  const config = TRANSITION_CONFIG[action];

  return prisma.$transaction(async (tx) => {
    const order = await tx.order.findUnique({
      where: { id: orderId },
    });

    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }

    assertTransitionRoleOwnership(user, order, action);

    if (
      action === 'cancel' &&
      user.role === 'CUSTOMER' &&
      order.status !== 'PLACED'
    ) {
      throw new AppError(
        409,
        'INVALID_STATE_TRANSITION',
        'Customers can only cancel orders while in PLACED status',
      );
    }

    const allowedTargets = ALLOWED_ORDER_TRANSITIONS[order.status];
    if (!allowedTargets.includes(config.targetStatus)) {
      throw new AppError(
        409,
        'INVALID_STATE_TRANSITION',
        `Cannot transition order from ${order.status} to ${config.targetStatus}`,
      );
    }

    if (action === 'accept' && order.paymentStatus !== 'PAID') {
      throw new AppError(
        409,
        'ORDER_NOT_PAID',
        'Order must be paid before the restaurant can accept it',
      );
    }

    if (options.version !== undefined && order.version !== options.version) {
      throw new AppError(
        409,
        'VERSION_CONFLICT',
        `Order version conflict: expected ${options.version}, current is ${order.version}`,
      );
    }

    const now = new Date();
    const updateData: Prisma.OrderUpdateManyMutationInput = {
      status: config.targetStatus,
      version: { increment: 1 },
      [config.timestampField]: now,
    };

    if (action === 'cancel' && options.reason !== undefined) {
      updateData.cancelReason = options.reason;
    }

    const updated = await tx.order.updateMany({
      where: {
        id: order.id,
        status: order.status,
        ...(options.version !== undefined ? { version: options.version } : {}),
      },
      data: updateData,
    });

    if (updated.count === 0) {
      throw new AppError(
        409,
        'VERSION_CONFLICT',
        'Order was modified concurrently by another request',
      );
    }

    if ((action === 'deliver' || action === 'cancel') && order.riderId) {
      await tx.rider.updateMany({
        where: {
          id: order.riderId,
          activeOrdersCount: { gt: 0 },
        },
        data: {
          activeOrdersCount: { decrement: 1 },
        },
      });
    }

    if (action === 'cancel') {
      await tx.dispatchOffer.updateMany({
        where: {
          orderId: order.id,
          status: 'PENDING',
        },
        data: {
          status: 'CANCELLED',
          respondedAt: now,
        },
      });
    }

    await tx.orderEvent.create({
      data: {
        orderId: order.id,
        eventType: config.eventType,
        fromStatus: order.status,
        toStatus: config.targetStatus,
        actorId: user.id,
        ...(action === 'cancel' && options.reason !== undefined
          ? { metadata: { reason: options.reason } }
          : {}),
      },
    });

    const refreshed = await tx.order.findUniqueOrThrow({
      where: { id: order.id },
      include: orderSummaryInclude,
    });

    return { order: serializeOrder(refreshed) };
  });
}
