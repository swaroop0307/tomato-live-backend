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

  // ------------------------------------------------------------------
  // 5) Rider rate limit bucket isolation: A calling B's URL gets 403
  //    and does NOT consume B's quota
  // ------------------------------------------------------------------
  const isoEv = await api("POST", "/api/eval/actors", {
    body: { riders: 2, restaurants: 0, customers: 0, near, rider_capacity: 2 },
  });
  assert.equal(isoEv.status, 201);
  const [riderA, riderB] = isoEv.body.riders;

  const bBefore = await api("GET", `/api/riders/${riderB.id}/offers`, {
    token: riderB.token,
  });
  assert.equal(bBefore.status, 200);
  const bRemBefore = Number(bBefore.headers.get("x-ratelimit-remaining"));

  // Rider A calls Rider B's URL 5 times -> all 403
  for (let i = 0; i < 5; i += 1) {
    const forbidden = await api("GET", `/api/riders/${riderB.id}/offers`, {
      token: riderA.token,
    });
    assert.equal(forbidden.status, 403);
    const forbiddenLoc = await api("POST", `/api/riders/${riderB.id}/location`, {
      token: riderA.token,
      body: near,
    });
    assert.equal(forbiddenLoc.status, 403);
  }

  const bAfter = await api("GET", `/api/riders/${riderB.id}/offers`, {
    token: riderB.token,
  });
  assert.equal(bAfter.status, 200);
  const bRemAfter = Number(bAfter.headers.get("x-ratelimit-remaining"));
  assert.equal(
    bRemAfter,
    bRemBefore - 1,
    `Expected rider B remaining to drop by only 1 (${bRemBefore} -> ${bRemBefore - 1}), got ${bRemAfter}`
  );
  console.log(
    `LIVE_RIDER_LIMIT_ISOLATION: PASS (B remaining ${bRemBefore} -> ${bRemAfter} after A's 403s)`
  );

  // ------------------------------------------------------------------
  // 6) Re-offer after cooldown: single rider rejects, is NOT re-offered
  //    during cooldown, then IS offered again after cooldown elapses
  // ------------------------------------------------------------------
  const reofferCooldownSeconds = Number(
    process.env.DISPATCH_REOFFER_COOLDOWN_SECONDS || 60
  );
  const reofferNear = {
    lat: Number((8 + Math.random() * 16).toFixed(4)),
    lng: Number((70 + Math.random() * 16).toFixed(4)),
  };
  const reEv = await api("POST", "/api/eval/actors", {
    body: { riders: 1, restaurants: 1, customers: 1, near: reofferNear, rider_capacity: 2 },
  });
  assert.equal(reEv.status, 201);
  const reRider = reEv.body.riders[0];
  const reRest = reEv.body.restaurants[0];
  const reCust = reEv.body.customers[0];

  await api("POST", `/api/riders/${reRider.id}/location`, {
    token: reRider.token,
    body: reofferNear,
  });

  const reOrder = await makeReadyOrder({
    customer: reCust,
    restaurant: reRest,
    near: reofferNear,
    dropoffLat: reofferNear.lat + 0.01,
    dropoffLng: reofferNear.lng,
  });

  const firstOffer = await waitFor(async () => {
    const r = await api("GET", `/api/riders/${reRider.id}/offers`, {
      token: reRider.token,
    });
    return r.body.offers?.find((o) => o.order_id === reOrder) ?? null;
  });

  const rejectRes = await api(
    "POST",
    `/api/riders/${reRider.id}/offers/${firstOffer.offer_id}/reject`,
    { token: reRider.token }
  );
  assert.equal(rejectRes.status, 200);

  // During cooldown, the rider must NOT immediately receive a new offer
  await sleep(3000);
  const duringCooldown = await api("GET", `/api/riders/${reRider.id}/offers`, {
    token: reRider.token,
  });
  assert.equal(
    duringCooldown.body.offers?.some((o) => o.order_id === reOrder),
    false,
    "Rider must not be re-offered before cooldown expires"
  );

  // Simulate cooldown elapsed on the rejected offer & ensure rider is fresh online
  const pastDate = new Date(Date.now() - (reofferCooldownSeconds + 5) * 1000);
  await prisma.dispatchOffer.update({
    where: { id: firstOffer.offer_id },
    data: { respondedAt: pastDate },
  });
  await api("POST", `/api/riders/${reRider.id}/location`, {
    token: reRider.token,
    body: reofferNear,
  });

  const reoffered = await waitFor(
    async () => {
      const r = await api("GET", `/api/riders/${reRider.id}/offers`, {
        token: reRider.token,
      });
      return r.body.offers?.find((o) => o.order_id === reOrder) ?? null;
    },
    { timeoutMs: 25000, intervalMs: 500 }
  );
  assert.notEqual(reoffered.offer_id, firstOffer.offer_id);

  const pendingCount = await prisma.dispatchOffer.count({
    where: { orderId: reOrder, riderId: reRider.id, status: "PENDING" },
  });
  assert.equal(pendingCount, 1);
  console.log(
    `LIVE_REOFFER_AFTER_COOLDOWN: PASS (newOffer=${reoffered.offer_id}, pending=${pendingCount})`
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
