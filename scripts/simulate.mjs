import "dotenv/config";
import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import pkg from "@prisma/client";

const { PrismaClient } = pkg;

const DEFAULT_BASE_URL =
  process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`;
const PAYMENT_WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET;

if (!PAYMENT_WEBHOOK_SECRET) {
  console.error("ERROR: PAYMENT_WEBHOOK_SECRET is required in environment.");
  process.exit(1);
}

const { values: rawArgs } = parseArgs({
  options: {
    "base-url": { type: "string", default: DEFAULT_BASE_URL },
    orders: { type: "string", default: "200" },
    riders: { type: "string", default: "100" },
    restaurants: { type: "string", default: "15" },
    customers: { type: "string", default: "50" },
    capacity: { type: "string", default: "2" },
    "ping-ms": { type: "string", default: "5000" },
    "poll-ms": { type: "string", default: "3000" },
    "pace-ms": { type: "string", default: "90000" },
    concurrency: { type: "string", default: "10" },
    "reject-rate": { type: "string", default: "0.05" },
    "track-sample": { type: "string", default: "5" },
    "drain-ms": { type: "string", default: "90000" },
    "no-db": { type: "boolean", default: false },
  },
});

const cfg = {
  baseUrl: rawArgs["base-url"].replace(/\/+$/, ""),
  orders: Number(rawArgs.orders),
  riders: Number(rawArgs.riders),
  restaurants: Number(rawArgs.restaurants),
  customers: Number(rawArgs.customers),
  capacity: Number(rawArgs.capacity),
  pingMs: Number(rawArgs["ping-ms"]),
  pollMs: Number(rawArgs["poll-ms"]),
  paceMs: Number(rawArgs["pace-ms"]),
  concurrency: Number(rawArgs.concurrency),
  rejectRate: Number(rawArgs["reject-rate"]),
  trackSample: Number(rawArgs["track-sample"]),
  drainMs: Number(rawArgs["drain-ms"]),
  noDb: Boolean(rawArgs["no-db"]),
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randBetween = (min, max) => min + Math.random() * (max - min);
const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return Math.round(sorted[idx]);
}

function summarizeLatencies(arr) {
  if (arr.length === 0) return "n/a";
  const sorted = [...arr].sort((a, b) => a - b);
  return `${percentile(sorted, 0.5)} / ${percentile(sorted, 0.95)} / ${Math.round(sorted[sorted.length - 1])} ms`;
}

const httpHistogram = new Map();
const errorSamples = [];
let http5xxCount = 0;

function recordHttpStatus(status) {
  if (status >= 400) {
    httpHistogram.set(status, (httpHistogram.get(status) ?? 0) + 1);
  }
  if (status >= 500) {
    http5xxCount += 1;
  }
}

function recordErrorSample({ step, url, status = null, message, body = null }) {
  if (errorSamples.length >= 5) return;
  errorSamples.push({
    step,
    url,
    status,
    message,
    body: typeof body === "string" ? body.slice(0, 200) : body,
  });
}

async function api(
  method,
  path,
  { token, body, headers = {}, raw = false, timeoutMs = 15000, step = "api" } = {}
) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payloadBody;
  if (body !== undefined) {
    h["Content-Type"] = "application/json";
    payloadBody = raw ? body : JSON.stringify(body);
  }

  const url = `${cfg.baseUrl}${path}`;
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: h,
      body: payloadBody,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (!(shuttingDown && err?.name === "AbortError")) {
      recordErrorSample({
        step,
        url,
        message: err?.cause?.code ? `${err.message} (${err.cause.code})` : err.message,
      });
    }
    throw new Error(`${method} ${url} failed: ${err.message}`);
  }
  recordHttpStatus(res.status);

  const text = await res.text();
  let parsed = text;
  try {
    parsed = JSON.parse(text);
  } catch {}

  if (res.status >= 400) {
    recordErrorSample({
      step,
      url,
      status: res.status,
      message: `HTTP ${res.status}`,
      body: text,
    });
  }

  return { status: res.status, body: parsed };
}

async function signedWebhook(orderId, total) {
  const t = Math.floor(Date.now() / 1000);
  const rawBody = JSON.stringify({
    id: `evt_${crypto.randomUUID()}`,
    type: "payment.succeeded",
    data: { order_id: orderId, amount: Number(total) },
  });
  const sig = crypto
    .createHmac("sha256", PAYMENT_WEBHOOK_SECRET)
    .update(`${t}.${rawBody}`)
    .digest("hex");

  return api("POST", "/api/payments/webhook", {
    headers: { "X-Signature": `t=${t},v1=${sig}` },
    body: rawBody,
    raw: true,
  });
}

async function spawnActorsChunked(clusterCenter) {
  const CHUNK = 15;
  const riders = [];
  const restaurants = [];
  const customers = [];

  const maxCount = Math.max(cfg.riders, cfg.restaurants, cfg.customers);
  const chunks = Math.ceil(maxCount / CHUNK) || 1;

  for (let c = 0; c < chunks; c += 1) {
    const rCount = Math.min(CHUNK, Math.max(0, cfg.riders - c * CHUNK));
    const restCount = Math.min(CHUNK, Math.max(0, cfg.restaurants - c * CHUNK));
    const custCount = Math.min(CHUNK, Math.max(0, cfg.customers - c * CHUNK));
    if (rCount === 0 && restCount === 0 && custCount === 0) break;

    const near = {
      lat: Number((clusterCenter.lat + randBetween(-0.012, 0.012)).toFixed(6)),
      lng: Number((clusterCenter.lng + randBetween(-0.012, 0.012)).toFixed(6)),
    };

    const res = await api("POST", "/api/eval/actors", {
      body: {
        riders: rCount,
        restaurants: restCount,
        customers: custCount,
        near,
        rider_capacity: cfg.capacity,
      },
      timeoutMs: 30000,
    });
    if (res.status !== 201) {
      throw new Error(`eval/actors failed: ${res.status} ${JSON.stringify(res.body)}`);
    }
    riders.push(...(res.body.riders || []));
    restaurants.push(...(res.body.restaurants || []));
    customers.push(...(res.body.customers || []));
    console.log(
      `[sim] chunk ${c + 1}/${chunks}: riders=${riders.length}/${cfg.riders}, restaurants=${restaurants.length}/${cfg.restaurants}, customers=${customers.length}/${cfg.customers}`
    );
  }

  return { riders, restaurants, customers };
}

async function runPool(items, concurrency, fn) {
  let idx = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (idx < items.length) {
        const current = items[idx];
        idx += 1;
        await fn(current);
      }
    }
  );
  await Promise.all(workers);
}

const clusterCenter = {
  lat: 10 + Math.random() * 16,
  lng: 72 + Math.random() * 14,
};

const stats = {
  created: 0,
  paid: 0,
  ready: 0,
  assigned: 0,
  picked_up: 0,
  delivered: 0,
  failed: 0,
  pingsSent: 0,
  pingErrors: 0,
  pingLatencies: [],
  dispatchLatencies: [],
  sseTotalEvents: 0,
  sseOrdersWithUpdates: new Set(),
};

const orderReadyAtMap = new Map();
const createdOrders = [];
const terminalOrderIds = new Set();
const sseControllers = [];
let shuttingDown = false;
let prisma = null;

try {
  console.log(
    `[sim] Bootstrapping ${cfg.orders} orders, ${cfg.riders} riders, ${cfg.restaurants} restaurants, ${cfg.customers} customers...`
  );
  const { riders, restaurants, customers } = await spawnActorsChunked(clusterCenter);

  const riderStates = riders.map((r) => ({
    ...r,
    lat: clusterCenter.lat + randBetween(-0.012, 0.012),
    lng: clusterCenter.lng + randBetween(-0.012, 0.012),
    active: 0,
    peakActive: 0,
    inFlightOffers: new Set(),
    rejectedOrders: new Set(),
  }));

  // Initial warm-up location ping
  await runPool(riderStates, 12, async (r) => {
    const t0 = performance.now();
    try {
      const res = await api("POST", `/api/riders/${r.id}/location`, {
        token: r.token,
        body: { lat: Number(r.lat.toFixed(6)), lng: Number(r.lng.toFixed(6)) },
      });
      stats.pingsSent += 1;
      stats.pingLatencies.push(performance.now() - t0);
      if (res.status >= 400) stats.pingErrors += 1;
    } catch {
      stats.pingsSent += 1;
      stats.pingErrors += 1;
    }
  });
  console.log(`[sim] initial warm-up pings complete (${riderStates.length} riders)`);

  // Moving rider workers (pingers + offer pollers)
  const riderLoops = riderStates.map(async (r) => {
    await sleep(Math.random() * cfg.pingMs);

    const pinger = (async () => {
      while (!shuttingDown) {
        r.lat = clamp(
          r.lat + randBetween(-0.0005, 0.0005),
          clusterCenter.lat - 0.015,
          clusterCenter.lat + 0.015
        );
        r.lng = clamp(
          r.lng + randBetween(-0.0005, 0.0005),
          clusterCenter.lng - 0.015,
          clusterCenter.lng + 0.015
        );
        const t0 = performance.now();
        try {
          const res = await api("POST", `/api/riders/${r.id}/location`, {
            token: r.token,
            body: { lat: Number(r.lat.toFixed(6)), lng: Number(r.lng.toFixed(6)) },
          });
          stats.pingsSent += 1;
          stats.pingLatencies.push(performance.now() - t0);
          if (res.status >= 400) stats.pingErrors += 1;
        } catch {
          stats.pingsSent += 1;
          stats.pingErrors += 1;
        }
        await sleep(cfg.pingMs);
      }
    })();

    const poller = (async () => {
      // Stagger initial poll so 100 riders do not stampede Postgres at t=0.
      await sleep(Math.random() * cfg.pollMs);
      while (!shuttingDown) {
        if (r.active >= r.capacity) {
          await sleep(cfg.pollMs);
          continue;
        }
        try {
          const res = await api("GET", `/api/riders/${r.id}/offers`, {
            token: r.token,
          });
          if (res.status === 200 && Array.isArray(res.body.offers)) {
            for (const offer of res.body.offers) {
              if (r.inFlightOffers.has(offer.offer_id)) continue;
              r.inFlightOffers.add(offer.offer_id);

              void (async () => {
                try {
                  const shouldReject =
                    Math.random() < cfg.rejectRate &&
                    !r.rejectedOrders.has(offer.order_id);

                  if (shouldReject) {
                    r.rejectedOrders.add(offer.order_id);
                    await api(
                      "POST",
                      `/api/riders/${r.id}/offers/${offer.offer_id}/reject`,
                      { token: r.token }
                    );
                    return;
                  }

                  const acc = await api(
                    "POST",
                    `/api/riders/${r.id}/offers/${offer.offer_id}/accept`,
                    { token: r.token }
                  );
                  if (acc.status !== 200) return;

                  stats.assigned += 1;
                  const readyAt = orderReadyAtMap.get(offer.order_id);
                  if (readyAt) {
                    stats.dispatchLatencies.push(performance.now() - readyAt);
                  }

                  r.active += 1;
                  if (r.active > r.peakActive) r.peakActive = r.active;

                  try {
                    await sleep(randBetween(1200, 2500));
                    if (shuttingDown) return;
                    const pick = await api(
                      "POST",
                      `/api/orders/${offer.order_id}/pickup`,
                      { token: r.token }
                    );
                    if (pick.status === 200) stats.picked_up += 1;

                    await sleep(randBetween(1200, 2500));
                    if (shuttingDown) return;
                    const deliv = await api(
                      "POST",
                      `/api/orders/${offer.order_id}/deliver`,
                      { token: r.token }
                    );
                    if (deliv.status === 200) {
                      stats.delivered += 1;
                      terminalOrderIds.add(offer.order_id);
                    }
                  } finally {
                    r.active = Math.max(0, r.active - 1);
                  }
                } catch {
                  // Ignore transient errors during shutdown
                }
              })();
            }
          }
        } catch {
          // Ignore transient poll errors
        }
        await sleep(cfg.pollMs * (0.8 + Math.random() * 0.4));
      }
    })();

    await Promise.all([pinger, poller]);
  });

  function startSseTracker(orderId, customerToken) {
    const controller = new AbortController();
    sseControllers.push(controller);
    void (async () => {
      try {
        const res = await fetch(
          `${cfg.baseUrl}/api/orders/${orderId}/track?token=${encodeURIComponent(customerToken)}`,
          { signal: controller.signal }
        );
        if (!res.ok || !res.body) return;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (!shuttingDown) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.startsWith("data: ")) continue;
            stats.sseTotalEvents += 1;
            stats.sseOrdersWithUpdates.add(orderId);
            try {
              const payload = JSON.parse(line.slice(6));
              if (payload.status === "DELIVERED" || payload.status === "CANCELLED") {
                controller.abort();
                return;
              }
            } catch {}
          }
        }
      } catch {
        // Expected on abort/shutdown
      }
    })();
  }

  // Order pipeline
  const simStartMs = performance.now();
  const orderIndices = Array.from({ length: cfg.orders }, (_, i) => i);

  await runPool(orderIndices, cfg.concurrency, async (i) => {
    if (cfg.paceMs > 0 && cfg.orders > 1) {
      const targetOffsetMs = (i / (cfg.orders - 1)) * cfg.paceMs;
      const elapsed = performance.now() - simStartMs;
      if (targetOffsetMs > elapsed) {
        await sleep(targetOffsetMs - elapsed);
      }
    }

    const customer = customers[i % customers.length];
    const restaurant = restaurants[i % restaurants.length];

    try {
      const createRes = await api("POST", "/api/orders", {
        token: customer.token,
        headers: { "Idempotency-Key": `sim-${crypto.randomUUID()}` },
        body: {
          restaurantId: restaurant.id,
          items: [{ name: "SimItem", quantity: 1, unitPrice: 150 }],
          dropoffLat: Number((clusterCenter.lat + randBetween(-0.012, 0.012)).toFixed(6)),
          dropoffLng: Number((clusterCenter.lng + randBetween(-0.012, 0.012)).toFixed(6)),
        },
      });
      if (createRes.status !== 201) {
        stats.failed += 1;
        return;
      }
      stats.created += 1;
      const orderId = createRes.body.id;
      createdOrders.push({ orderId, restaurantToken: restaurant.token });

      if (i < cfg.trackSample) {
        startSseTracker(orderId, customer.token);
      }

      const whRes = await signedWebhook(orderId, createRes.body.total);
      if (whRes.status !== 200) {
        stats.failed += 1;
        return;
      }
      stats.paid += 1;

      const accRes = await api("POST", `/api/orders/${orderId}/accept`, {
        token: restaurant.token,
      });
      if (accRes.status !== 200) {
        stats.failed += 1;
        return;
      }

      const readyRes = await api("POST", `/api/orders/${orderId}/ready`, {
        token: restaurant.token,
      });
      if (readyRes.status !== 200) {
        stats.failed += 1;
        return;
      }
      stats.ready += 1;
      orderReadyAtMap.set(orderId, performance.now());
    } catch {
      stats.failed += 1;
    }
  });

  // Drain phase
  const drainDeadline = Date.now() + cfg.drainMs;
  let lastLog = 0;
  while (
    Date.now() < drainDeadline &&
    terminalOrderIds.size < stats.created
  ) {
    if (Date.now() - lastLog >= 10_000) {
      lastLog = Date.now();
      console.log(
        `[sim] draining: delivered=${stats.delivered}/${stats.created}, assigned=${stats.assigned}, picked_up=${stats.picked_up}`
      );
    }
    await sleep(500);
  }

  shuttingDown = true;
  for (const c of sseControllers) c.abort();
  await Promise.allSettled(riderLoops);

  // Cancel any unfinished orders so sweeper does not keep spinning
  const unfinished = createdOrders.filter((o) => !terminalOrderIds.has(o.orderId));
  await runPool(unfinished, 10, async ({ orderId, restaurantToken }) => {
    await api("POST", `/api/orders/${orderId}/cancel`, {
      token: restaurantToken,
      body: { reason: "simulation drain cleanup" },
    }).catch(() => {});
  });

  // DB Invariants
  let duplicateAcceptedOrders = 0;
  let capacityBreaches = 0;
  let missingAssignmentEvents = 0;

  if (!cfg.noDb && createdOrders.length > 0) {
    prisma = new PrismaClient();
    const orderIds = createdOrders.map((o) => o.orderId);
    const riderIds = riderStates.map((r) => r.id);

    const [acceptedOffers, dbRiders, dbOrders, events] = await Promise.all([
      prisma.dispatchOffer.findMany({
        where: { orderId: { in: orderIds }, status: "ACCEPTED" },
        select: { orderId: true },
      }),
      prisma.rider.findMany({
        where: { id: { in: riderIds } },
        select: { id: true, capacity: true, activeOrdersCount: true },
      }),
      prisma.order.findMany({
        where: { id: { in: orderIds }, riderId: { not: null } },
        select: { id: true },
      }),
      prisma.orderEvent.findMany({
        where: {
          orderId: { in: orderIds },
          eventType: { in: ["RIDER_ASSIGNED", "OFFER_CREATED"] },
        },
        select: { orderId: true, eventType: true },
      }),
    ]);

    const acceptedByOrder = new Map();
    for (const o of acceptedOffers) {
      acceptedByOrder.set(o.orderId, (acceptedByOrder.get(o.orderId) ?? 0) + 1);
    }
    for (const count of acceptedByOrder.values()) {
      if (count > 1) duplicateAcceptedOrders += 1;
    }

    const riderById = new Map(dbRiders.map((r) => [r.id, r]));
    for (const r of riderStates) {
      const dbR = riderById.get(r.id);
      if (r.peakActive > r.capacity || (dbR && dbR.activeOrdersCount > dbR.capacity)) {
        capacityBreaches += 1;
      }
    }

    const eventsByOrder = new Map();
    for (const e of events) {
      if (!eventsByOrder.has(e.orderId)) eventsByOrder.set(e.orderId, []);
      eventsByOrder.get(e.orderId).push(e.eventType);
    }
    for (const o of dbOrders) {
      const list = eventsByOrder.get(o.id) || [];
      const assignedCount = list.filter((t) => t === "RIDER_ASSIGNED").length;
      const offerCount = list.filter((t) => t === "OFFER_CREATED").length;
      if (assignedCount !== 1 || offerCount < 1) {
        missingAssignmentEvents += 1;
      }
    }
  }

  const deliveryRate = stats.created > 0 ? stats.delivered / stats.created : 0;
  const histObj = Object.fromEntries(httpHistogram.entries());

  console.log("\n=== SIMULATION REPORT ===");
  console.log(
    `Orders: created=${stats.created}, paid=${stats.paid}, ready=${stats.ready}, assigned=${stats.assigned}, picked_up=${stats.picked_up}, delivered=${stats.delivered}, failed=${stats.failed}`
  );
  console.log(`HTTP 4xx/5xx: ${JSON.stringify(histObj)}`);
  console.log(
    `Location pings: sent=${stats.pingsSent}, errors=${stats.pingErrors}, p50/p95/max=${summarizeLatencies(stats.pingLatencies)}`
  );
  console.log(
    `Dispatch latency (READY->accepted): p50/p95/max=${summarizeLatencies(stats.dispatchLatencies)}`
  );
  console.log(
    `SSE sample: streams=${Math.min(cfg.trackSample, stats.created)}, total_events=${stats.sseTotalEvents}, orders_with_updates=${stats.sseOrdersWithUpdates.size}`
  );
  if (errorSamples.length > 0) {
    console.log(`Error samples: ${JSON.stringify(errorSamples)}`);
  }
  if (!cfg.noDb) {
    console.log(
      `Invariants: duplicate_accepted_orders=${duplicateAcceptedOrders}, capacity_breaches=${capacityBreaches}, missing_assignment_events=${missingAssignmentEvents}`
    );
  }

  const passed =
    duplicateAcceptedOrders === 0 &&
    capacityBreaches === 0 &&
    missingAssignmentEvents === 0 &&
    http5xxCount === 0 &&
    deliveryRate >= 0.95;

  process.exitCode = passed ? 0 : 1;
} catch (err) {
  console.error("[sim] Fatal error:", err?.message ?? err);
  process.exitCode = 1;
} finally {
  shuttingDown = true;
  for (const c of sseControllers) c.abort();
  if (prisma) {
    await prisma.$disconnect();
  }
}
