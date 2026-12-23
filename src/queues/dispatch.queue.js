import { Queue } from "bullmq";
import Redis from "ioredis";
import { DISPATCH_SWEEP_INTERVAL_MS, env } from "../constants.js";

export const DISPATCH_QUEUE_NAME = "tomato-dispatch";

const queueConnection = new Redis(env.REDIS_URL, {
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
});

queueConnection.on("error", (err) => {
  console.error("[dispatch-queue] redis error:", err.message);
});

export const dispatchQueue = new Queue(DISPATCH_QUEUE_NAME, {
  connection: queueConnection,
  defaultJobOptions: {
    attempts: 5,
    backoff: {
      type: "exponential",
      delay: 1000,
    },
    removeOnComplete: 500,
    removeOnFail: 1000,
  },
});

export function enqueueOrderDispatch(orderId, attempt = 0, delayMs = 0) {
  return dispatchQueue.add(
    "dispatch-order",
    { orderId, attempt },
    {
      jobId: `dispatch-order-${orderId}-a${attempt}-${Date.now()}`,
      delay: delayMs > 0 ? delayMs : 0,
    }
  );
}

export function enqueueOfferTimeout({ offerId, orderId, riderId, delayMs }) {
  return dispatchQueue.add(
    "offer-timeout",
    { offerId, orderId, riderId },
    {
      jobId: `offer-timeout-${offerId}`,
      delay: delayMs,
    }
  );
}

export const DISPATCH_SWEEP_JOB = "dispatch-sweep";

/**
 * Registers ONE repeatable sweeper job (idempotent: same scheduler id on every
 * boot, so multiple instances never create duplicates).
 */
export function scheduleDispatchSweeper() {
  return dispatchQueue.upsertJobScheduler(
    "dispatch-sweeper",
    { every: DISPATCH_SWEEP_INTERVAL_MS },
    {
      name: DISPATCH_SWEEP_JOB,
      data: {},
      opts: { removeOnComplete: 10, removeOnFail: 50 },
    }
  );
}

export async function closeDispatchQueue() {
  await Promise.allSettled([dispatchQueue.close(), queueConnection.quit()]);
}
