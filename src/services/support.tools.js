import { REDIS_KEYS, RIDER_OFFLINE_SECONDS } from "../constants.js";
import { prisma } from "../db/index.js";
import { redis } from "../db/redis.js";
import { calculateOrderEta } from "./eta.service.js";

export const DELAY_THRESHOLDS_MINUTES = {
  PAYMENT_PENDING_LOW: 2,
  PAYMENT_PENDING_MEDIUM: 5,
  RESTAURANT_ACCEPT_MEDIUM: 5,
  RESTAURANT_ACCEPT_HIGH: 10,
  RESTAURANT_PREP_MEDIUM: 20,
  RESTAURANT_PREP_HIGH: 35,
  NO_RIDER_READY_AGE: 3,
  RIDER_PICKUP_MEDIUM: 10,
  RIDER_PICKUP_HIGH: 20,
  RIDER_TRANSIT_MEDIUM: 25,
  RIDER_TRANSIT_HIGH: 40,
};

const MS_PER_MINUTE = 60_000;

function minutesSince(dateValue, nowMs) {
  if (!dateValue) {
    return 0;
  }
  const ts = dateValue instanceof Date ? dateValue.getTime() : new Date(dateValue).getTime();
  if (!Number.isFinite(ts)) {
    return 0;
  }
  return Math.max(0, (nowMs - ts) / MS_PER_MINUTE);
}

function toIso(dateValue) {
  if (!dateValue) {
    return null;
  }
  return dateValue instanceof Date ? dateValue.toISOString() : String(dateValue);
}

/**
 * Factory returning 4 zero-argument, read-only tools strictly bound to `boundOrderId`.
 * None of these tools accept an `orderId` parameter, preventing prompt-injection cross-order reads.
 */
export function createOrderSupportTools(boundOrderId) {
  async function get_order_snapshot() {
    const order = await prisma.order.findUnique({
      where: { id: boundOrderId },
      select: {
        id: true,
        status: true,
        total: true,
        paymentStatus: true,
        dispatchStatus: true,
        placedAt: true,
        acceptedAt: true,
        readyAt: true,
        assignedAt: true,
        pickedUpAt: true,
        deliveredAt: true,
        cancelledAt: true,
        cancelReason: true,
        restaurantId: true,
        riderId: true,
        pickupLat: true,
        pickupLng: true,
        dropoffLat: true,
        dropoffLng: true,
      },
    });

    if (!order) {
      return null;
    }

    return {
      id: order.id,
      status: order.status,
      total: Number(order.total).toFixed(2),
      paymentStatus: order.paymentStatus,
      dispatchStatus: order.dispatchStatus,
      placedAt: toIso(order.placedAt),
      acceptedAt: toIso(order.acceptedAt),
      readyAt: toIso(order.readyAt),
      assignedAt: toIso(order.assignedAt),
      pickedUpAt: toIso(order.pickedUpAt),
      deliveredAt: toIso(order.deliveredAt),
      cancelledAt: toIso(order.cancelledAt),
      cancelReason: order.cancelReason ?? null,
      restaurantId: order.restaurantId,
      riderId: order.riderId ?? null,
      pickupLat: order.pickupLat,
      pickupLng: order.pickupLng,
      dropoffLat: order.dropoffLat,
      dropoffLng: order.dropoffLng,
    };
  }

  async function get_order_timeline_and_offers() {
    const [events, offers] = await Promise.all([
      prisma.orderEvent.findMany({
        where: { orderId: boundOrderId },
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          eventType: true,
          fromStatus: true,
          toStatus: true,
          actorId: true,
          metadata: true,
          createdAt: true,
        },
      }),
      prisma.dispatchOffer.findMany({
        where: { orderId: boundOrderId },
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          riderId: true,
          status: true,
          attemptNumber: true,
          expiresAt: true,
          respondedAt: true,
          createdAt: true,
        },
      }),
    ]);

    const offerSummary = {
      PENDING: 0,
      ACCEPTED: 0,
      REJECTED: 0,
      EXPIRED: 0,
      CANCELLED: 0,
      total: offers.length,
      latestOfferAt: offers.length > 0 ? toIso(offers[offers.length - 1].createdAt) : null,
    };

    for (const offer of offers) {
      if (offer.status in offerSummary) {
        offerSummary[offer.status] += 1;
      }
    }

    return {
      events: events.map((e) => ({
        eventType: e.eventType,
        fromStatus: e.fromStatus,
        toStatus: e.toStatus,
        createdAt: toIso(e.createdAt),
      })),
      latestEventAt: events.length > 0 ? toIso(events[events.length - 1].createdAt) : null,
      offerSummary,
    };
  }

  async function get_live_rider_and_eta() {
    const snapshot = await get_order_snapshot();
    if (!snapshot) {
      return null;
    }

    let riderLocation = null;
    let online = false;
    let lastSeenAgeSeconds = null;

    if (snapshot.riderId) {
      try {
        const [lastSeenScore, locHash] = await Promise.all([
          redis.zscore(REDIS_KEYS.RIDERS_LAST_SEEN, snapshot.riderId),
          redis.hgetall(`${REDIS_KEYS.RIDER_LOC_PREFIX}${snapshot.riderId}`),
        ]);

        if (lastSeenScore !== null) {
          const lastSeenMs = Number(lastSeenScore);
          if (Number.isFinite(lastSeenMs)) {
            lastSeenAgeSeconds = Math.max(0, Math.round((Date.now() - lastSeenMs) / 1000));
            online = lastSeenAgeSeconds <= RIDER_OFFLINE_SECONDS;
          }
        }

        if (locHash && locHash.lat !== undefined && locHash.lng !== undefined) {
          const lat = Number(locHash.lat);
          const lng = Number(locHash.lng);
          if (Number.isFinite(lat) && Number.isFinite(lng)) {
            riderLocation = { lat, lng };
          }
        }
      } catch (err) {
        console.error("[support-tools] redis read error:", err.message);
      }
    }

    const eta = calculateOrderEta({
      status: snapshot.status,
      pickupLat: snapshot.pickupLat,
      pickupLng: snapshot.pickupLng,
      dropoffLat: snapshot.dropoffLat,
      dropoffLng: snapshot.dropoffLng,
      riderLocation,
    });

    return {
      rider_assigned: Boolean(snapshot.riderId),
      online: snapshot.riderId ? online : false,
      last_seen_age_seconds: snapshot.riderId ? lastSeenAgeSeconds : null,
      eta_minutes: eta.eta_minutes,
      distance_km: eta.distance_km,
    };
  }

  async function classify_delay_for_ops() {
    const [snapshot, timeline, riderEta] = await Promise.all([
      get_order_snapshot(),
      get_order_timeline_and_offers(),
      get_live_rider_and_eta(),
    ]);

    if (!snapshot) {
      return {
        is_delayed: false,
        delay_reason: "ON_TIME",
        severity: "NONE",
        evidence: "Order not found.",
      };
    }

    const nowMs = Date.now();
    const { status, paymentStatus, riderId, placedAt, acceptedAt, readyAt, assignedAt, pickedUpAt, cancelReason } = snapshot;
    const { events, offerSummary } = timeline;

    if (status === "CANCELLED") {
      return {
        is_delayed: false,
        delay_reason: "ORDER_CANCELLED",
        severity: "LOW",
        evidence: cancelReason ? `Order was cancelled (${cancelReason}).` : "Order was cancelled.",
      };
    }

    if (status === "DELIVERED") {
      return {
        is_delayed: false,
        delay_reason: "ON_TIME",
        severity: "NONE",
        evidence: "Order has been delivered.",
      };
    }

    if (status === "PLACED" && paymentStatus !== "PAID") {
      const ageMin = minutesSince(placedAt, nowMs);
      if (ageMin >= DELAY_THRESHOLDS_MINUTES.PAYMENT_PENDING_LOW) {
        const severity = ageMin >= DELAY_THRESHOLDS_MINUTES.PAYMENT_PENDING_MEDIUM ? "MEDIUM" : "LOW";
        return {
          is_delayed: true,
          delay_reason: "PAYMENT_PENDING",
          severity,
          evidence: `Order placed ${Math.round(ageMin)}m ago with paymentStatus=${paymentStatus}.`,
        };
      }
    }

    if (status === "PLACED" && paymentStatus === "PAID") {
      const ageMin = minutesSince(placedAt, nowMs);
      if (ageMin >= DELAY_THRESHOLDS_MINUTES.RESTAURANT_ACCEPT_MEDIUM) {
        const severity = ageMin >= DELAY_THRESHOLDS_MINUTES.RESTAURANT_ACCEPT_HIGH ? "HIGH" : "MEDIUM";
        return {
          is_delayed: true,
          delay_reason: "RESTAURANT_ACCEPT_DELAY",
          severity,
          evidence: `Paid order waiting ${Math.round(ageMin)}m for restaurant acceptance.`,
        };
      }
    }

    if (status === "ACCEPTED") {
      const ageMin = minutesSince(acceptedAt ?? placedAt, nowMs);
      if (ageMin >= DELAY_THRESHOLDS_MINUTES.RESTAURANT_PREP_MEDIUM) {
        const severity = ageMin >= DELAY_THRESHOLDS_MINUTES.RESTAURANT_PREP_HIGH ? "HIGH" : "MEDIUM";
        return {
          is_delayed: true,
          delay_reason: "RESTAURANT_PREP_DELAY",
          severity,
          evidence: `Order in ACCEPTED state for ${Math.round(ageMin)}m without becoming READY.`,
        };
      }
    }

    if (status === "READY" && !riderId) {
      const hasExpiredEvent = events.some((e) =>
        ["OFFER_EXPIRED", "OFFER_TIMEOUT"].includes(e.eventType)
      );
      if (offerSummary.EXPIRED > 0 || hasExpiredEvent) {
        const severity = offerSummary.EXPIRED >= 2 ? "HIGH" : "MEDIUM";
        return {
          is_delayed: true,
          delay_reason: "RIDER_OFFER_TIMEOUT",
          severity,
          evidence: `${offerSummary.EXPIRED} dispatch offer(s) expired while order is READY and unassigned.`,
        };
      }

      const hasExhaustedEvent = events.some((e) =>
        ["DISPATCH_EXHAUSTED", "NO_RIDER_AVAILABLE"].includes(e.eventType)
      );
      const readyAgeMin = minutesSince(readyAt ?? placedAt, nowMs);
      if (
        hasExhaustedEvent ||
        (readyAgeMin >= DELAY_THRESHOLDS_MINUTES.NO_RIDER_READY_AGE && offerSummary.PENDING === 0)
      ) {
        return {
          is_delayed: true,
          delay_reason: "NO_RIDER_AVAILABLE",
          severity: "HIGH",
          evidence: hasExhaustedEvent
            ? "Dispatch exhausted with no available rider (DISPATCH_EXHAUSTED)."
            : `Order READY for ${Math.round(readyAgeMin)}m with no active PENDING offer.`,
        };
      }
    }

    if (riderId && (status === "READY" || status === "PICKED_UP") && riderEta && !riderEta.online) {
      return {
        is_delayed: true,
        delay_reason: "RIDER_OFFLINE",
        severity: "HIGH",
        evidence:
          riderEta.last_seen_age_seconds !== null
            ? `Assigned rider last seen ${riderEta.last_seen_age_seconds}s ago (> ${RIDER_OFFLINE_SECONDS}s).`
            : "Assigned rider has no recent location ping in Redis.",
      };
    }

    if (status === "READY" && riderId) {
      const ageMin = minutesSince(assignedAt ?? readyAt, nowMs);
      if (ageMin >= DELAY_THRESHOLDS_MINUTES.RIDER_PICKUP_MEDIUM) {
        const severity = ageMin >= DELAY_THRESHOLDS_MINUTES.RIDER_PICKUP_HIGH ? "HIGH" : "MEDIUM";
        return {
          is_delayed: true,
          delay_reason: "RIDER_PICKUP_DELAY",
          severity,
          evidence: `Rider assigned ${Math.round(ageMin)}m ago; order still READY for pickup.`,
        };
      }
    }

    if (status === "PICKED_UP") {
      const ageMin = minutesSince(pickedUpAt, nowMs);
      if (ageMin >= DELAY_THRESHOLDS_MINUTES.RIDER_TRANSIT_MEDIUM) {
        const severity = ageMin >= DELAY_THRESHOLDS_MINUTES.RIDER_TRANSIT_HIGH ? "HIGH" : "MEDIUM";
        return {
          is_delayed: true,
          delay_reason: "RIDER_TRANSIT_DELAY",
          severity,
          evidence: `Order in transit (PICKED_UP) for ${Math.round(ageMin)}m.`,
        };
      }
    }

    return {
      is_delayed: false,
      delay_reason: "ON_TIME",
      severity: "NONE",
      evidence: `Order is progressing normally in ${status} status.`,
    };
  }

  return {
    get_order_snapshot,
    get_order_timeline_and_offers,
    get_live_rider_and_eta,
    classify_delay_for_ops,
  };
}
