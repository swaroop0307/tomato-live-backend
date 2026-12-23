import { Queue } from "bullmq";
import Redis from "ioredis";
import { env } from "../constants.js";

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

export async function closeDispatchQueue() {
  await Promise.allSettled([dispatchQueue.close(), queueConnection.quit()]);
}
