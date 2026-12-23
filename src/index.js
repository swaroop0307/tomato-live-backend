import "dotenv/config";
import { app } from "./app.js";
import { env, PORT } from "./constants.js";
import { prisma } from "./db/index.js";
import { redis } from "./db/redis.js";
import { closeDispatchQueue } from "./queues/dispatch.queue.js";
import {
  closeDispatchWorker,
  startDispatchWorker,
} from "./workers/dispatch.worker.js";
import { closeTrackingService } from "./services/tracking.service.js";

startDispatchWorker();

const server = app.listen(PORT, () => {
  console.log(
    `[server] Tomato Live listening on port ${PORT} (${env.NODE_ENV})`
  );
});

let isShuttingDown = false;

async function shutdown(signal) {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;
  console.log(`[server] received ${signal}, shutting down gracefully...`);

  const forceExitTimer = setTimeout(() => {
    console.error("[server] forced shutdown after timeout");
    process.exit(1);
  }, 10_000);
  forceExitTimer.unref();

  try {
    await new Promise((resolve, reject) => {
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
    });

    await Promise.allSettled([
      closeTrackingService(),
      closeDispatchWorker(),
      closeDispatchQueue(),
      prisma.$disconnect(),
      redis.quit(),
    ]);
    clearTimeout(forceExitTimer);
    console.log("[server] shutdown complete");
    process.exit(0);
  } catch (err) {
    console.error("[server] error during shutdown:", err);
    clearTimeout(forceExitTimer);
    process.exit(1);
  }
}

process.on("SIGINT", () => {
  void shutdown("SIGINT");
});

process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});
