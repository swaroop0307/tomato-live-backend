import pkg from "@prisma/client";
import { Worker } from "bullmq";
import Redis from "ioredis";
import {
  DISPATCH_MAX_NO_RIDER_RETRIES,
  DISPATCH_NO_RIDER_RETRY_MS,
  DISPATCH_OFFER_TTL_SECONDS,
  DISPATCH_RADIUS_KM,
  env,
} from "../constants.js";
import { prisma } from "../db/index.js";
import {
  atomicExpireOffer,
  countOffersForOrder,
  createDispatchOffer,
  findActiveOfferByOrderId,
  listOfferedRiderIdsForOrder,
} from "../models/dispatchOffer.model.js";
import { createOrderEvent } from "../models/orderEvent.model.js";
import { findRidersByIds } from "../models/rider.model.js";
import {
  DISPATCH_QUEUE_NAME,
  enqueueOfferTimeout,
  enqueueOrderDispatch,
} from "../queues/dispatch.queue.js";
import { findNearestOnlineRiderIds } from "../services/location.service.js";

const { Prisma } = pkg;

let dispatchWorker = null;
let workerConnection = null;

async function handleDispatchOrder(job) {
  const { orderId, attempt = 0 } = job.data;
  const now = new Date();

  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      restaurant: {
        select: { id: true, lat: true, lng: true },
      },
    },
  });

  if (!order || order.status !== "READY" || order.riderId !== null) {
    return;
  }

  const existingActiveOffer = await findActiveOfferByOrderId(orderId, now);
  if (existingActiveOffer) {
    return;
  }

  const previousOffers = await listOfferedRiderIdsForOrder(orderId);
  const excludeIds = previousOffers.map((row) => row.riderId);

  const nearbyCandidates = await findNearestOnlineRiderIds({
    lat: order.restaurant.lat,
    lng: order.restaurant.lng,
    radiusKm: DISPATCH_RADIUS_KM,
    excludeIds,
  });

  const riderRecords = await findRidersByIds(
    nearbyCandidates.map((candidate) => candidate.riderId)
  );
  const ridersById = new Map(riderRecords.map((rider) => [rider.id, rider]));

  let selected = null;
  for (const candidate of nearbyCandidates) {
    const rider = ridersById.get(candidate.riderId);
    if (rider && rider.activeOrdersCount < rider.capacity) {
      selected = { rider, distanceKm: candidate.distanceKm };
      break;
    }
  }

  if (!selected) {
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
    });
    return;
  }

  const offerTtlMs = DISPATCH_OFFER_TTL_SECONDS * 1000;
  let createdOffer = null;

  try {
    createdOffer = await prisma.$transaction(async (tx) => {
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
        return null;
      }

      const activeOffer = await findActiveOfferByOrderId(orderId, txNow, tx);
      if (activeOffer) {
        return null;
      }

      const attemptNumber = (await countOffersForOrder(orderId, tx)) + 1;
      const expiresAt = new Date(txNow.getTime() + offerTtlMs);

      // Note: Prisma OfferStatus uses "PENDING" for active/offered rows.
      const offer = await createDispatchOffer(
        {
          orderId,
          riderId: selected.rider.id,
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
            riderId: selected.rider.id,
            attemptNumber,
            distanceKm: selected.distanceKm,
            expiresAt: expiresAt.toISOString(),
          },
        },
        tx
      );

      return offer;
    });
  } catch (err) {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    ) {
      return;
    }
    throw err;
  }

  if (createdOffer) {
    await enqueueOfferTimeout({
      offerId: createdOffer.id,
      orderId,
      riderId: createdOffer.riderId,
      delayMs: offerTtlMs,
    });
  }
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
  });

  if (expired) {
    await enqueueOrderDispatch(orderId, 0, 0);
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
      }
    },
    {
      connection: workerConnection,
      concurrency: 10,
    }
  );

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
