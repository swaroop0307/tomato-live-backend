import cors from 'cors';
import express, { type Request, type Response } from 'express';
import helmet from 'helmet';
import { prisma } from './config/db';
import { env } from './config/env';
import { redis } from './config/redis';
import { authRouter } from './modules/auth/auth.routes';
import { evalRouter } from './modules/eval/eval.routes';
import { ordersRouter } from './modules/orders/orders.routes';
import { errorHandler, notFoundHandler } from './shared/errors';

export const app = express();

app.use(helmet());
app.use(cors());
app.use(express.json());

app.get('/health', async (_req: Request, res: Response) => {
  const checks = {
    postgres: false,
    redis: false,
  };

  try {
    await prisma.$queryRaw`SELECT 1`;
    checks.postgres = true;
  } catch (err) {
    console.error('[health] postgres check failed:', err);
  }

  try {
    const pong = await redis.ping();
    checks.redis = pong === 'PONG';
  } catch (err) {
    console.error('[health] redis check failed:', err);
  }

  const healthy = checks.postgres && checks.redis;
  res.status(healthy ? 200 : 503).json({
    status: healthy ? 'ok' : 'degraded',
    checks,
  });
});

app.use('/api/auth', authRouter);
app.use('/api/orders', ordersRouter);

if (env.ENABLE_EVAL_HOOKS) {
  app.use('/api/eval', evalRouter);
}

app.use(notFoundHandler);
app.use(errorHandler);
