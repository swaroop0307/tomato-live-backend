import cors from "cors";
import express from "express";
import helmet from "helmet";
import swaggerUi from "swagger-ui-express";
import { env } from "./constants.js";
import { prisma } from "./db/index.js";
import { redis } from "./db/redis.js";
import { openapiSpec } from "./docs/openapi.js";
import {
  errorHandler,
  notFoundHandler,
} from "./middlewares/error.middleware.js";
import { authRouter } from "./routes/auth.routes.js";
import { dispatchRouter } from "./routes/dispatch.routes.js";
import { evalRouter } from "./routes/eval.routes.js";
import { ordersRouter } from "./routes/orders.routes.js";
import { paymentsRouter } from "./routes/payments.routes.js";
import { ridersRouter } from "./routes/riders.routes.js";
import { supportRouter } from "./routes/support.routes.js";

export const app = express();

app.set("trust proxy", 1);

app.use(helmet());
app.use(cors());
app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

app.get("/health", async (_req, res) => {
  const checks = {
    postgres: false,
    redis: false,
  };

  try {
    await prisma.$queryRaw`SELECT 1`;
    checks.postgres = true;
  } catch (err) {
    console.error("[health] postgres check failed:", err);
  }

  try {
    const pong = await redis.ping();
    checks.redis = pong === "PONG";
  } catch (err) {
    console.error("[health] redis check failed:", err);
  }

  const healthy = checks.postgres && checks.redis;
  res.status(healthy ? 200 : 503).json({
    status: healthy ? "ok" : "degraded",
    checks,
  });
});

app.use("/api/auth", authRouter);
app.use("/api/dispatch", dispatchRouter);
app.use("/api/orders", ordersRouter);
app.use("/api/payments", paymentsRouter);
app.use("/api/riders", ridersRouter);
app.use("/api/support", supportRouter);

if (env.ENABLE_EVAL_HOOKS) {
  app.use("/api/eval", evalRouter);
}

app.get("/docs/openapi.json", (_req, res) => res.json(openapiSpec));
app.use(
  "/docs",
  swaggerUi.serve,
  swaggerUi.setup(openapiSpec, { customSiteTitle: "Tomato Live API" })
);

app.use(notFoundHandler);
app.use(errorHandler);
