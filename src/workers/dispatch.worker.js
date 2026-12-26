import pkg from "@prisma/client";
import { Worker } from "bullmq";
import Redis from "ioredis";
import {
  DISPATCH_MAX_NO_RIDER_RETRIES,
  DISPATCH_NO_RIDER_RETRY_MS,
  DISPATCH_OFFER_TTL_SECONDS,
  DISPATCH_RADIUS_KM,
  DISPATCH_REOFFER_COOLDOWN_SECONDS,
  DISPATCH_SWEEP_STALE_MS,
  env,
} from "../constants.js";
import { prisma } from "../db/index.js";
import {
  atomicExpireOffer,
  countOffersForOrder,
  countPendingOffersByRiderIds,
  createDispatchOffer,
  findActiveOfferByOrderId,
  listOrderOfferHistory,
} from "../models/dispatchOffer.model.js";
import { createOrderEvent } from "../models/orderEvent.model.js";
import { findRidersByIds } from "../models/rider.model.js";
import {
  DISPATCH_QUEUE_NAME,
  DISPATCH_SWEEP_JOB,
  enqueueOfferTimeout,
  enqueueOrderDispatch,
  scheduleDispatchSweeper,
} from "../queues/dispatch.queue.js";
import { scoreDispatchCandidate } from "../services/batching.service.js";
import { findNearestOnlineRiderIds } from "../services/location.service.js";
import { getSurgeSnapshot } from "../services/surge.service.js";

const { Prisma } = pkg;

let dispatchWorker = null;
let workerConnection = null;

async function handleDispatchOrder(job) {
  const { orderId, attempt = 0 } = job.data;
  const now = new Date();

  const [order, existingActiveOffer, offerHistory, surge] = await Promise.all([
    prisma.order.findUnique({
      where: { id: orderId },
      include: {
        restaurant: {
          select: { id: true, lat: true, lng: true },
        },
      },
    }),
    findActiveOfferByOrderId(orderId, now),
    listOrderOfferHistory(orderId),
    getSurgeSnapshot(),
  ]);

  if (
    !order ||
    order.status !== "READY" ||
    order.riderId !== null ||
    existingActiveOffer
  ) {
    return;
  }

  // Classify each previously offered rider by their latest offer.
  // Never-offered riders are always preferred; REJECTED/EXPIRED riders become
  // eligible again only after DISPATCH_REOFFER_COOLDOWN_SECONDS.
  const cooldownCutoffMs =
    now.getTime() - DISPATCH_REOFFER_COOLDOWN_SECONDS * 1000;
  const latestOfferByRider = new Map();
  const pendingRiderIds = new Set();
  for (const row of offerHistory) {
    if (row.status === "PENDING") {
      pendingRiderIds.add(row.riderId);
    }
    if (!latestOfferByRider.has(row.riderId)) {
      latestOfferByRider.set(row.riderId, row);
    }
  }

  const excludeIds = [];
  const reofferEligibleIds = new Set();
  for (const [riderId, latest] of latestOfferByRider.entries()) {
    if (pendingRiderIds.has(riderId)) {
      excludeIds.push(riderId);
      continue;
    }
    const endedAtMs = (latest.respondedAt ?? latest.createdAt).getTime();
    if (
      (latest.status === "REJECTED" || latest.status === "EXPIRED") &&
      endedAtMs < cooldownCutoffMs
    ) {
      reofferEligibleIds.add(riderId);
      continue;
    }
    excludeIds.push(riderId);
  }

  const nearbyCandidates = await findNearestOnlineRiderIds({
    lat: order.restaurant.lat,
    lng: order.restaurant.lng,
    radiusKm: surge.searchRadiusKm ?? DISPATCH_RADIUS_KM,
    excludeIds,
  });

  const candidateIds = nearbyCandidates.map((candidate) => candidate.riderId);
  // Count live PENDING offers and load active orders in parallel (0 extra WAN RTT)
  // for capacity gating + route-aware 2-order batching.
  const [riderRecords, pendingByRider, activeOrders] = await Promise.all([
    findRidersByIds(candidateIds),
    countPendingOffersByRiderIds(candidateIds, now),
    candidateIds.length > 0
      ? prisma.order.findMany({
          where: {
            riderId: { in: candidateIds },
            status: { in: ["READY", "PICKED_UP"] },
          },
          select: {
            id: true,
            riderId: true,
            pickupLat: true,
            pickupLng: true,
            dropoffLat: true,
            dropoffLng: true,
          },
        })
      : Promise.resolve([]),
  ]);
  const ridersById = new Map(riderRecords.map((rider) => [rider.id, rider]));
  const activeOrdersByRider = new Map();
  for (const activeOrder of activeOrders) {
    if (!activeOrdersByRider.has(activeOrder.riderId)) {
      activeOrdersByRider.set(activeOrder.riderId, []);
    }
    activeOrdersByRider.get(activeOrder.riderId).push(activeOrder);
  }

  // Cheap pre-filter + route-aware batch scoring (no locks yet). The real,
  // race-free capacity check happens under a row lock in tryCreateOffer().
  const preferredViable = [];
  const reofferViable = [];
  for (const candidate of nearbyCandidates) {
    const rider = ridersById.get(candidate.riderId);
    const pending = pendingByRider.get(candidate.riderId) ?? 0;
    if (!rider || rider.activeOrdersCount + pending >= rider.capacity) {
      continue;
    }

    const scored = scoreDispatchCandidate({
      candidate,
      rider,
      existingOrders: activeOrdersByRider.get(candidate.riderId) ?? [],
      newOrder: order,
      maxPickupKm: surge.maxPickupKm,
      maxDetourKm: surge.maxDetourKm,
    });
    if (!scored) {
      // Skip off-route busy rider whose detour exceeds threshold.
      continue;
    }

    const entry = {
      ...candidate,
      score: scored.score,
      batchInfo: scored.batchInfo,
    };
    if (reofferEligibleIds.has(candidate.riderId)) {
      reofferViable.push(entry);
    } else {
      preferredViable.push(entry);
    }
  }
  preferredViable.sort((a, b) => a.score - b.score);
  reofferViable.sort((a, b) => a.score - b.score);
  const viable = [...preferredViable, ...reofferViable];

  const offerTtlMs = DISPATCH_OFFER_TTL_SECONDS * 1000;
  let createdOffer = null;

  for (const candidate of viable) {
    const outcome = await tryCreateOffer({
      orderId,
      riderId: candidate.riderId,
      distanceKm: candidate.distanceKm,
      offerTtlMs,
      batchInfo: candidate.batchInfo,
      surge,
    });
    if (outcome.status === "CREATED") {
      createdOffer = outcome.offer;
      break;
    }
    if (outcome.status === "STOP") {
      return;
    }
    // FULL: another job just filled this rider, try the next nearest.
  }

  if (!createdOffer) {
    await handleNoRider(orderId, attempt);
    return;
  }

  await enqueueOfferTimeout({
    offerId: createdOffer.id,
    orderId,
    riderId: createdOffer.riderId,
    delayMs: offerTtlMs,
  });
}

/**
 * One short transaction per candidate rider. It locks ONLY that rider's row
 * (FOR UPDATE), so parallel jobs offering to the same rider run one at a time
 * and the second one sees the first one's committed PENDING offer. Holding one
 * rider lock per transaction means two jobs can never deadlock on each other.
 */
const TX_OPTIONS = { maxWait: 10000, timeout: 15000 };

async function tryCreateOffer({
  orderId,
  riderId,
  distanceKm,
  offerTtlMs,
  batchInfo = null,
  surge = null,
}) {
  try {
    return await prisma.$transaction(async (tx) => {
      const txNow = new Date();
      const freshOrder = await tx.order.findUnique({
        where: { id: orderId },
        select: { id: true, status: true, riderId: true },
      });

      if (
        !freshOrder ||
        freshOrder.status !== "READY" ||
        freshOrder.riderId !== null
      ) {
        return { status: "STOP" };
      }

      const activeOffer = await findActiveOfferByOrderId(orderId, txNow, tx);
      if (activeOffer) {
        return { status: "STOP" };
      }

      const locked = await tx.$queryRaw`
        SELECT capacity, active_orders_count
        FROM riders
        WHERE id = ${riderId}::uuid
        FOR UPDATE
      `;
      if (locked.length === 0) {
        return { status: "FULL" };
      }
      const pendingMap = await countPendingOffersByRiderIds(
        [riderId],
        txNow,
        tx
      );
      const pending = pendingMap.get(riderId) ?? 0;
      if (
        Number(locked[0].active_orders_count) + pending >=
        Number(locked[0].capacity)
      ) {
        return { status: "FULL" };
      }

      const attemptNumber = (await countOffersForOrder(orderId, tx)) + 1;
      const expiresAt = new Date(txNow.getTime() + offerTtlMs);

      // Note: Prisma OfferStatus uses "PENDING" for active/offered rows.
      const offer = await createDispatchOffer(
        {
          orderId,
          riderId,
          status: "PENDING",
          attemptNumber,
          expiresAt,
        },
        tx
      );

      await tx.order.updateMany({
        where: { id: orderId, status: "READY", riderId: null },
        data: { dispatchStatus: "OFFERING" },
      });

      await createOrderEvent(
        {
          orderId,
          eventType: "OFFER_CREATED",
          fromStatus: "READY",
          toStatus: "READY",
          actorId: "dispatch_worker",
          metadata: {
            offerId: offer.id,
            riderId,
            attemptNumber,
            distanceKm,
            expiresAt: expiresAt.toISOString(),
            batched: Boolean(batchInfo),
            ...(batchInfo
              ? {
                  existingOrderId: batchInfo.existingOrderId,
                  pickupDistKm: batchInfo.pickupDistKm,
                  detourKm: batchInfo.detourKm,
                }
              : {}),
            ...(surge
              ? {
                  surgeLevel: surge.surgeLevel,
                  surgeMultiplier: surge.surgeMultiplier,
                  searchRadiusKm: surge.searchRadiusKm,
                }
              : {}),
          },
        },
        tx
      );

      return { status: "CREATED", offer };
    }, TX_OPTIONS);
  } catch (err) {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    ) {
      return { status: "STOP" };
    }
    throw err;
  }
}

async function handleNoRider(orderId, attempt) {
  if (attempt < DISPATCH_MAX_NO_RIDER_RETRIES) {
    await enqueueOrderDispatch(
      orderId,
      attempt + 1,
      DISPATCH_NO_RIDER_RETRY_MS
    );
    return;
  }

  await prisma.$transaction(async (tx) => {
    await tx.order.updateMany({
      where: {
        id: orderId,
        status: "READY",
        riderId: null,
      },
      data: {
        dispatchStatus: "EXHAUSTED",
      },
    });
    await createOrderEvent(
      {
        orderId,
        eventType: "DISPATCH_EXHAUSTED",
        fromStatus: "READY",
        toStatus: "READY",
        actorId: "dispatch_worker",
        metadata: { attempts: attempt + 1 },
      },
      tx
    );
  }, TX_OPTIONS);
}

async function handleOfferTimeout(job) {
  const { offerId, orderId } = job.data;
  const now = new Date();

  const expired = await prisma.$transaction(async (tx) => {
    const result = await atomicExpireOffer({ id: offerId, now }, tx);
    if (result.count !== 1) {
      return false;
    }

    await createOrderEvent(
      {
        orderId,
        eventType: "OFFER_EXPIRED",
        actorId: "dispatch_worker",
        metadata: { offerId },
      },
      tx
    );
    return true;
  }, TX_OPTIONS);

  if (expired) {
    await enqueueOrderDispatch(orderId, 0, 0);
  }
}

/**
 * Safety net: re-queues READY, unassigned orders that would otherwise be stuck
 * (dispatch EXHAUSTED, or the enqueue after READY was lost).
 */
async function handleDispatchSweep() {
  const now = new Date();
  const staleBefore = new Date(now.getTime() - DISPATCH_SWEEP_STALE_MS);

  const candidates = await prisma.order.findMany({
    where: {
      status: "READY",
      riderId: null,
      OR: [
        { dispatchStatus: "EXHAUSTED" },
        { dispatchStatus: "UNASSIGNED", readyAt: { lt: staleBefore } },
      ],
    },
    select: { id: true, dispatchStatus: true },
    take: 200,
  });

  for (const order of candidates) {
    if (order.dispatchStatus === "EXHAUSTED") {
      // Claim it atomically so overlapping sweeps enqueue it only once.
      const claimed = await prisma.order.updateMany({
        where: {
          id: order.id,
          status: "READY",
          riderId: null,
          dispatchStatus: "EXHAUSTED",
        },
        data: { dispatchStatus: "UNASSIGNED" },
      });
      if (claimed.count === 0) {
        continue;
      }
    }
    await enqueueOrderDispatch(order.id, 0, 0);
  }
}

export function startDispatchWorker() {
  if (dispatchWorker) {
    return dispatchWorker;
  }

  workerConnection = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  });

  workerConnection.on("error", (err) => {
    console.error("[dispatch-worker] redis error:", err.message);
  });

  dispatchWorker = new Worker(
    DISPATCH_QUEUE_NAME,
    async (job) => {
      if (job.name === "dispatch-order") {
        await handleDispatchOrder(job);
        return;
      }
      if (job.name === "offer-timeout") {
        await handleOfferTimeout(job);
        return;
      }
      if (job.name === DISPATCH_SWEEP_JOB) {
        await handleDispatchSweep();
      }
    },
    {
      connection: workerConnection,
      concurrency: 4,
    }
  );

  scheduleDispatchSweeper().catch((err) => {
    console.error("[dispatch-worker] failed to schedule sweeper:", err.message);
  });

  dispatchWorker.on("failed", (job, err) => {
    console.error(
      `[dispatch-worker] job ${job?.name} (${job?.id}) failed:`,
      err.message
    );
  });

  return dispatchWorker;
}

export async function closeDispatchWorker() {
  const tasks = [];
  if (dispatchWorker) {
    tasks.push(dispatchWorker.close());
    dispatchWorker = null;
  }
  if (workerConnection) {
    tasks.push(workerConnection.quit());
    workerConnection = null;
  }
  await Promise.allSettled(tasks);
}
