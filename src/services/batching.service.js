import { haversineKm } from "./eta.service.js";

function round2(value) {
  return Math.round(value * 100) / 100;
}

/**
 * Evaluates whether a 2nd order can be batched onto a rider who already holds `existingOrder`.
 * Computes pickup separation and best-case incremental drop-off detour in km (pure in-memory).
 */
export function evaluateBatchCompatibility({
  existingOrder,
  newOrder,
  maxPickupKm = 2.5,
  maxDetourKm = 2.5,
}) {
  const pickupDistKm = haversineKm(
    existingOrder.pickupLat,
    existingOrder.pickupLng,
    newOrder.pickupLat,
    newOrder.pickupLng
  );

  if (pickupDistKm > maxPickupKm) {
    return {
      compatible: false,
      existingOrderId: existingOrder.id,
      pickupDistKm: round2(pickupDistKm),
      detourKm: null,
    };
  }

  const baseRouteKm = haversineKm(
    existingOrder.pickupLat,
    existingOrder.pickupLng,
    existingOrder.dropoffLat,
    existingOrder.dropoffLng
  );
  const dropoffDistKm = haversineKm(
    existingOrder.dropoffLat,
    existingOrder.dropoffLng,
    newOrder.dropoffLat,
    newOrder.dropoffLng
  );

  // Best 2-drop order after picking up both orders: existing->new or new->existing.
  const routeExistingFirst =
    pickupDistKm +
    haversineKm(
      newOrder.pickupLat,
      newOrder.pickupLng,
      existingOrder.dropoffLat,
      existingOrder.dropoffLng
    ) +
    dropoffDistKm;

  const routeNewFirst =
    pickupDistKm +
    haversineKm(
      newOrder.pickupLat,
      newOrder.pickupLng,
      newOrder.dropoffLat,
      newOrder.dropoffLng
    ) +
    dropoffDistKm;

  const detourKm = Math.max(
    0,
    Math.min(routeExistingFirst, routeNewFirst) - baseRouteKm
  );

  return {
    compatible: detourKm <= maxDetourKm,
    existingOrderId: existingOrder.id,
    pickupDistKm: round2(pickupDistKm),
    detourKm: round2(detourKm),
  };
}

/**
 * Scores a candidate rider for dispatch. Returns null if the rider is busy on an
 * incompatible off-route order.
 *
 * - Idle rider: score = distanceKm
 * - Busy rider with compatible route (activeOrdersCount >= 1):
 *   score = distanceKm + detourKm * 0.5 + 0.5 (batches cleanly when route fits)
 */
export function scoreDispatchCandidate({
  candidate,
  rider,
  existingOrders = [],
  newOrder,
  maxPickupKm = 2.5,
  maxDetourKm = 2.5,
}) {
  if (rider.activeOrdersCount === 0 || existingOrders.length === 0) {
    return {
      score: round2(candidate.distanceKm),
      batchInfo: null,
    };
  }

  // Evaluate against the rider's current active order (2-order batching).
  const check = evaluateBatchCompatibility({
    existingOrder: existingOrders[0],
    newOrder,
    maxPickupKm,
    maxDetourKm,
  });

  if (!check.compatible) {
    return null;
  }

  return {
    score: round2(candidate.distanceKm + check.detourKm * 0.5 + 0.5),
    batchInfo: {
      batched: true,
      existingOrderId: check.existingOrderId,
      pickupDistKm: check.pickupDistKm,
      detourKm: check.detourKm,
    },
  };
}
