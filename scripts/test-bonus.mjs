import "dotenv/config";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import pkg from "@prisma/client";
import { redis } from "../src/db/redis.js";
import { scoreDispatchCandidate } from "../src/services/batching.service.js";
import { computeSurgeTier } from "../src/services/surge.service.js";

const { PrismaClient } = pkg;
const BASE_URL =
  process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`;
const PAYMENT_WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET;

assert.ok(
  PAYMENT_WEBHOOK_SECRET,
  "PAYMENT_WEBHOOK_SECRET must be set in environment"
);

const prisma = new PrismaClient();
const createdOrders = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, path, { token, body, headers = {}, raw = false } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payloadBody;
  if (body !== undefined) {
    h["Content-Type"] = "application/json";
    payloadBody = raw ? body : JSON.stringify(body);
  }
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: h,
    body: payloadBody,
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let parsed = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, body: parsed, headers: res.headers };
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

async function makeReadyOrder({ customer, restaurant, near, dropoffLat, dropoffLng }) {
  const createRes = await api("POST", "/api/orders", {
    token: customer.token,
    headers: { "Idempotency-Key": `bonus-${crypto.randomUUID()}` },
    body: {
      restaurantId: restaurant.id,
      items: [{ name: "BonusItem", quantity: 1, unitPrice: 150 }],
      dropoffLat,
      dropoffLng,
    },
  });
  assert.equal(createRes.status, 201);
  const orderId = createRes.body.id;
  createdOrders.push({ orderId, restaurantToken: restaurant.token });

  const whRes = await signedWebhook(orderId, createRes.body.total);
  assert.equal(whRes.status, 200);
  const accRes = await api("POST", `/api/orders/${orderId}/accept`, {
    token: restaurant.token,
  });
  assert.equal(accRes.status, 200);
  const readyRes = await api("POST", `/api/orders/${orderId}/ready`, {
    token: restaurant.token,
  });
  assert.equal(readyRes.status, 200);
  return orderId;
}

async function waitFor(fn, { timeoutMs = 20000, intervalMs = 400 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await sleep(intervalMs);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

try {
  // ------------------------------------------------------------------
  // 1) Pure unit proof: Route-aware batching & Surge tiers
  // ------------------------------------------------------------------
  const existing = {
    id: "order-existing",
    pickupLat: 17.385,
    pickupLng: 78.486,
    dropoffLat: 17.405,
    dropoffLng: 78.486,
  };
  const sameCorridor = scoreDispatchCandidate({
    candidate: { riderId: "r1", distanceKm: 0.3 },
    rider: { activeOrdersCount: 1, capacity: 2 },
    existingOrders: [existing],
    newOrder: {
      pickupLat: 17.386,
      pickupLng: 78.486,
      dropoffLat: 17.408,
      dropoffLng: 78.486,
    },
    maxPickupKm: 2.5,
    maxDetourKm: 2.5,
  });
  assert.ok(sameCorridor && sameCorridor.batchInfo?.batched === true);

  const offRoute = scoreDispatchCandidate({
    candidate: { riderId: "r1", distanceKm: 0.3 },
    rider: { activeOrdersCount: 1, capacity: 2 },
    existingOrders: [existing],
    newOrder: {
      pickupLat: 17.386,
      pickupLng: 78.486,
      dropoffLat: 17.33,
      dropoffLng: 78.486,
    },
    maxPickupKm: 2.5,
    maxDetourKm: 2.5,
  });
  assert.equal(offRoute, null, "Off-route busy rider must be skipped");

  const lowTier = computeSurgeTier(2, 10);
  const highTier = computeSurgeTier(12, 10);
  const surgeTier = computeSurgeTier(25, 10);
  assert.equal(lowTier.surgeLevel, "LOW");
  assert.equal(highTier.surgeLevel, "HIGH");
  assert.equal(highTier.searchRadiusKm, 8);
  assert.equal(surgeTier.surgeLevel, "SURGE");
  assert.equal(surgeTier.surgeMultiplier, 2.0);
  assert.equal(surgeTier.searchRadiusKm, 10);
  console.log("UNIT_BATCHING_AND_SURGE: PASS");

  // ------------------------------------------------------------------
  // 2) Live Batching proof: 1 rider (cap 2) gets 2nd same-corridor order
  //    and OFFER_CREATED records batched=true + detourKm
  // ------------------------------------------------------------------
  const near = {
    lat: Number((10 + Math.random() * 14).toFixed(4)),
    lng: Number((72 + Math.random() * 14).toFixed(4)),
  };
  const ev = await api("POST", "/api/eval/actors", {
    body: { riders: 1, restaurants: 1, customers: 1, near, rider_capacity: 2 },
  });
  assert.equal(ev.status, 201);
  const rider = ev.body.riders[0];
  const rest = ev.body.restaurants[0];
  const cust = ev.body.customers[0];

  await api("POST", `/api/riders/${rider.id}/location`, {
    token: rider.token,
    body: near,
  });

  // Order 1 -> offered & accepted so rider has activeOrdersCount=1
  const order1 = await makeReadyOrder({
    customer: cust,
    restaurant: rest,
    near,
    dropoffLat: near.lat + 0.015,
    dropoffLng: near.lng,
  });
  const offer1 = await waitFor(async () => {
    const r = await api("GET", `/api/riders/${rider.id}/offers`, {
      token: rider.token,
    });
    return r.body.offers?.find((o) => o.order_id === order1) ?? null;
  });
  const acc1 = await api(
    "POST",
    `/api/riders/${rider.id}/offers/${offer1.offer_id}/accept`,
    { token: rider.token }
  );
  assert.equal(acc1.status, 200);

  // Order 2 (same corridor) -> MUST be batched onto the same rider
  const order2 = await makeReadyOrder({
    customer: cust,
    restaurant: rest,
    near,
    dropoffLat: near.lat + 0.018,
    dropoffLng: near.lng,
  });
  const offer2 = await waitFor(async () => {
    const r = await api("GET", `/api/riders/${rider.id}/offers`, {
      token: rider.token,
    });
    return r.body.offers?.find((o) => o.order_id === order2) ?? null;
  });
  assert.ok(offer2, "Expected same-corridor order2 to be offered to busy rider");

  const offer2Event = await prisma.orderEvent.findFirst({
    where: { orderId: order2, eventType: "OFFER_CREATED" },
    orderBy: { createdAt: "desc" },
  });
  assert.equal(offer2Event?.metadata?.batched, true);
  assert.equal(offer2Event?.metadata?.existingOrderId, order1);
  assert.equal(typeof offer2Event?.metadata?.detourKm, "number");
  assert.ok(offer2Event?.metadata?.surgeLevel);
  console.log(
    `LIVE_BATCHING: PASS (batched=true, detourKm=${offer2Event.metadata.detourKm}, surge=${offer2Event.metadata.surgeLevel})`
  );

  // ------------------------------------------------------------------
  // 3) Live Surge Endpoint proof
  // ------------------------------------------------------------------
  const surgeRes = await api("GET", "/api/dispatch/surge?fresh=true");
  assert.equal(surgeRes.status, 200);
  assert.ok(["LOW", "NORMAL", "HIGH", "SURGE"].includes(surgeRes.body.surgeLevel));
  assert.equal(typeof surgeRes.body.surgeMultiplier, "number");
  assert.equal(typeof surgeRes.body.searchRadiusKm, "number");
  assert.equal(typeof surgeRes.body.onlineRiders, "number");
  assert.equal(typeof surgeRes.body.pendingReadyOrders, "number");
  console.log(
    `LIVE_SURGE_ENDPOINT: PASS (level=${surgeRes.body.surgeLevel}, mult=${surgeRes.body.surgeMultiplier}, radius=${surgeRes.body.searchRadiusKm}km, ratio=${surgeRes.body.demandRatio})`
  );

  // ------------------------------------------------------------------
  // 4) Live Redis Rate Limit proof (POST /api/support/ask: 20/min per user)
  // ------------------------------------------------------------------
  const burst = await Promise.all(
    Array.from({ length: 24 }, () =>
      api("POST", "/api/support/ask", {
        token: cust.token,
        body: { question: "status?", order_id: order1 },
      })
    )
  );
  const okCount = burst.filter((r) => r.status === 200).length;
  const limited = burst.filter((r) => r.status === 429);
  assert.ok(okCount >= 1, "Expected normal requests to succeed with 200");
  assert.ok(limited.length >= 1, `Expected 429 responses after exceeding 20/min, got ${limited.length}`);
  const sample429 = limited[0];
  assert.equal(sample429.body?.error?.code, "RATE_LIMIT_EXCEEDED");
  assert.ok(sample429.headers.get("retry-after"), "Missing Retry-After header");
  assert.equal(sample429.headers.get("x-ratelimit-limit"), "20");
  assert.equal(sample429.headers.get("x-ratelimit-remaining"), "0");
  assert.ok(sample429.headers.get("x-ratelimit-reset"), "Missing X-RateLimit-Reset header");
  console.log(
    `LIVE_RATE_LIMIT: PASS (ok=${okCount}, limited429=${limited.length}, retryAfter=${sample429.headers.get("retry-after")}s)`
  );
} finally {
  await Promise.allSettled(
    createdOrders.map(({ orderId, restaurantToken }) =>
      api("POST", `/api/orders/${orderId}/cancel`, {
        token: restaurantToken,
        body: { reason: "bonus test cleanup" },
      })
    )
  );
  await prisma.$disconnect();
  await redis.quit().catch(() => {});
}
