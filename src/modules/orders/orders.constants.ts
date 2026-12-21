import type { OrderStatus, Prisma } from '@prisma/client';

export const ALLOWED_ORDER_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

export interface SerializableOrderInput {
  id: string;
  customerId: string;
  restaurantId: string;
  riderId: string | null;
  status: OrderStatus;
  paymentStatus: string;
  dispatchStatus: string;
  items: Prisma.JsonValue;
  total: Prisma.Decimal | string | number;
  pickupLat: number;
  pickupLng: number;
  dropoffLat: number;
  dropoffLng: number;
  placedAt: Date | string;
  paidAt: Date | string | null;
  acceptedAt: Date | string | null;
  readyAt: Date | string | null;
  assignedAt: Date | string | null;
  pickedUpAt: Date | string | null;
  deliveredAt: Date | string | null;
  cancelledAt: Date | string | null;
  cancelReason: string | null;
  version: number;
}

function toFixedDecimalString(value: Prisma.Decimal | string | number): string {
  if (typeof value === 'object' && value !== null && 'toFixed' in value) {
    return value.toFixed(2);
  }
  return Number(value).toFixed(2);
}

function toIsoString(value: Date | string | null): string | null {
  if (value === null) {
    return null;
  }
  return value instanceof Date ? value.toISOString() : value;
}

export function serializeOrder<T extends SerializableOrderInput>(order: T) {
  return {
    ...order,
    total: toFixedDecimalString(order.total),
    placedAt: order.placedAt instanceof Date ? order.placedAt.toISOString() : order.placedAt,
    paidAt: toIsoString(order.paidAt),
    acceptedAt: toIsoString(order.acceptedAt),
    readyAt: toIsoString(order.readyAt),
    assignedAt: toIsoString(order.assignedAt),
    pickedUpAt: toIsoString(order.pickedUpAt),
    deliveredAt: toIsoString(order.deliveredAt),
    cancelledAt: toIsoString(order.cancelledAt),
  };
}
