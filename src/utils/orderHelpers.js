import { createHash } from "node:crypto";

function toFixedDecimalString(value) {
  if (
    typeof value === "object" &&
    value !== null &&
    typeof value.toFixed === "function"
  ) {
    return value.toFixed(2);
  }
  return Number(value).toFixed(2);
}

function toIsoString(value) {
  if (value === null || value === undefined) {
    return null;
  }
  return value instanceof Date ? value.toISOString() : value;
}

export function serializeOrder(order) {
  return {
    ...order,
    total: toFixedDecimalString(order.total),
    placedAt:
      order.placedAt instanceof Date
        ? order.placedAt.toISOString()
        : order.placedAt,
    paidAt: toIsoString(order.paidAt),
    acceptedAt: toIsoString(order.acceptedAt),
    readyAt: toIsoString(order.readyAt),
    assignedAt: toIsoString(order.assignedAt),
    pickedUpAt: toIsoString(order.pickedUpAt),
    deliveredAt: toIsoString(order.deliveredAt),
    cancelledAt: toIsoString(order.cancelledAt),
  };
}

export function formatOrderResponse(order) {
  return {
    id: order.id,
    status: order.status,
    total: order.total,
    order,
  };
}

export function computeTotalCents(items) {
  return items.reduce(
    (sum, item) => sum + Math.round(item.unitPrice * 100) * item.quantity,
    0
  );
}

export function formatCents(totalCents) {
  return (totalCents / 100).toFixed(2);
}

function canonicalizeValue(value) {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (value !== null && typeof value === "object") {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) {
        sorted[key] = canonicalizeValue(value[key]);
      }
    }
    return sorted;
  }
  return value;
}

export function computeRequestHash(payload) {
  const canonicalJson = JSON.stringify(canonicalizeValue(payload));
  return createHash("sha256").update(canonicalJson).digest("hex");
}
