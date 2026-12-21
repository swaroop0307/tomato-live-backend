import { app } from './app';
import { prisma } from './config/db';
import { env } from './config/env';
import { redis } from './config/redis';

const server = app.listen(env.PORT, () => {
  console.log(`[server] Tomato Live listening on port ${env.PORT} (${env.NODE_ENV})`);
});

let isShuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;
  console.log(`[server] received ${signal}, shutting down gracefully...`);

  const forceExitTimer = setTimeout(() => {
    console.error('[server] forced shutdown after timeout');
    process.exit(1);
  }, 10_000);
  forceExitTimer.unref();

  try {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
    });

    await Promise.allSettled([prisma.$disconnect(), redis.quit()]);
    clearTimeout(forceExitTimer);
    console.log('[server] shutdown complete');
    process.exit(0);
  } catch (err) {
    console.error('[server] error during shutdown:', err);
    clearTimeout(forceExitTimer);
    process.exit(1);
  }
}

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});

process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});
