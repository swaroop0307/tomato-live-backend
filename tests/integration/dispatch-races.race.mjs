import "dotenv/config";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, test } from "node:test";
import pkg from "@prisma/client";

const { PrismaClient } = pkg;

const BASE_URL =
  process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`;
const PAYMENT_WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET;
const DISPATCH_OFFER_TTL_SECONDS = Number(
  process.env.DISPATCH_OFFER_TTL_SECONDS || 30
);

assert.ok(
  PAYMENT_WEBHOOK_SECRET,
  "PAYMENT_WEBHOOK_SECRET must be set in environment"
);

const prisma = new PrismaClient();
const createdOrders = [];
const activePingers = [];

const base = {
  lat: 8 + Math.random() * 20,
  lng: 70 + Math.random() * 20,
};

function nearForTest(index) {
  return {
    lat: Number((base.lat + index * 0.6).toFixed(6)),
    lng: Number(base.lng.toFixed(6)),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, path, { token, body, headers = {}, raw = false } = {}) {
  const h = { ...headers };
  if (token) {
    h.Authorization = `Bearer ${token}`;
  }
  let payloadBody;
  if (body !== undefined) {
    h["Content-Type"] = "application/json";
    payloadBody = raw ? body : JSON.stringify(body);
  }

  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: h,
    body: payloadBody,
    signal: AbortSignal.timeout(15000),
  });

  const text = await res.text();
  let parsed = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Keep raw text if not JSON
  }

  return { status: res.status, body: parsed, headers: res.headers };
}

async function signedWebhook(orderId, total) {
  const t = Math.floor(Date.now() / 1000);
  const rawBody = JSON.stringify({
    id: `evt_${crypto.randomUUID()}`,
    type: "payment.succeeded",
    data: {
      order_id: orderId,
      amount: Number(total),
    },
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

async function makeReadyOrder({ customer, restaurant, near }) {
  const createRes = await api("POST", "/api/orders", {
    token: customer.token,
    headers: { "Idempotency-Key": `race-${crypto.randomUUID()}` },
    body: {
      restaurantId: restaurant.id,
      items: [{ name: "RaceItem", quantity: 1, unitPrice: 150 }],
      dropoffLat: near.lat + 0.01,
      dropoffLng: near.lng + 0.01,
    },
  });
  assert.equal(
    createRes.status,
    201,
    `createOrder failed: ${createRes.status} ${JSON.stringify(createRes.body)}`
  );

  const orderId = createRes.body.id;
  createdOrders.push({ orderId, restaurantToken: restaurant.token });

  const whRes = await signedWebhook(orderId, createRes.body.total);
  assert.equal(
    whRes.status,
    200,
    `webhook failed: ${whRes.status} ${JSON.stringify(whRes.body)}`
  );

  const accRes = await api("POST", `/api/orders/${orderId}/accept`, {
    token: restaurant.token,
  });
  assert.equal(
    accRes.status,
    200,
    `accept failed: ${accRes.status} ${JSON.stringify(accRes.body)}`
  );

  const readyRes = await api("POST", `/api/orders/${orderId}/ready`, {
    token: restaurant.token,
  });
  assert.equal(
    readyRes.status,
    200,
    `ready failed: ${readyRes.status} ${JSON.stringify(readyRes.body)}`
  );

  return orderId;
}

async function waitFor(fn, { timeoutMs = 15000, intervalMs = 400 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) {
        return value;
      }
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs);
  }
  if (lastError) {
    throw lastError;
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function startPinger(riders, coordsFn) {
  const pingAll = () =>
    Promise.allSettled(
      riders.map((rider, idx) => {
        const coords = coordsFn(rider, idx);
        return api("POST", `/api/riders/${rider.id}/location`, {
          token: rider.token,
          body: coords,
        });
      })
    );

  void pingAll();
  const timer = setInterval(() => {
    void pingAll();
  }, 15000);
  timer.unref();

  const stop = () => clearInterval(timer);
  activePingers.push(stop);
  return stop;
}

after(async () => {
  for (const stop of activePingers) {
    stop();
  }
  await Promise.allSettled(
    createdOrders.map(({ orderId, restaurantToken }) =>
      api("POST", `/api/orders/${orderId}/cancel`, {
        token: restaurantToken,
        body: { reason: "test cleanup" },
      })
    )
  );
  await prisma.$disconnect();
});

test("1) Idempotent creation race", { timeout: 30000 }, async () => {
  const near = nearForTest(1);
  const ev = await api("POST", "/api/eval/actors", {
    body: { riders: 0, restaurants: 1, customers: 1, near },
  });
  assert.equal(ev.status, 201);
  const restaurant = ev.body.restaurants[0];
  const customer = ev.body.customers[0];

  const key = `idem-race-${crypto.randomUUID()}`;
  const body = {
    restaurantId: restaurant.id,
    items: [{ name: "Biryani", quantity: 2, unitPrice: 125 }],
    dropoffLat: near.lat + 0.01,
    dropoffLng: near.lng + 0.01,
  };

  const results = await Promise.all(
    Array.from({ length: 10 }, () =>
      api("POST", "/api/orders", {
        token: customer.token,
        headers: { "Idempotency-Key": key },
        body,
      })
    )
  );

  for (const r of results) {
    assert.ok(r.status >= 200 && r.status < 300, `Unexpected status ${r.status}`);
  }

  const orderIds = new Set(results.map((r) => r.body.id));
  assert.equal(orderIds.size, 1, `Expected 1 distinct orderId, got ${orderIds.size}`);

  const [orderId] = [...orderIds];
  createdOrders.push({ orderId, restaurantToken: restaurant.token });

  const dbCount = await prisma.order.count({
    where: { customerId: customer.id },
  });
  assert.equal(dbCount, 1);
});

test("2) Parallel accept race", { timeout: 45000 }, async () => {
  const near = nearForTest(2);
  const ev = await api("POST", "/api/eval/actors", {
    body: { riders: 1, restaurants: 1, customers: 1, near, rider_capacity: 2 },
  });
  assert.equal(ev.status, 201);
  const rider = ev.body.riders[0];
  const restaurant = ev.body.restaurants[0];
  const customer = ev.body.customers[0];

  const stopPinger = startPinger([rider], () => near);
  try {
    const orderId = await makeReadyOrder({ customer, restaurant, near });

    const offer = await waitFor(
      async () => {
        const res = await api("GET", `/api/riders/${rider.id}/offers`, {
          token: rider.token,
        });
        assert.equal(res.status, 200);
        return res.body.offers.find((o) => o.order_id === orderId) ?? null;
      },
      { timeoutMs: 15000, intervalMs: 300 }
    );

    const accepts = await Promise.all(
      Array.from({ length: 10 }, () =>
        api("POST", `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
          token: rider.token,
        })
      )
    );

    const ok = accepts.filter((r) => r.status === 200);
    const failed = accepts.filter((r) => r.status >= 400 && r.status < 500);
    assert.equal(ok.length, 1, `Expected 1x 200, got ${ok.length}`);
    assert.equal(failed.length, 9, `Expected 9x 4xx, got ${failed.length}`);

    const allowedCodes = new Set([
      "OFFER_EXPIRED",
      "OFFER_NOT_ACTIVE",
      "OFFER_NOT_FOUND",
      "ORDER_ALREADY_ASSIGNED",
      "RIDER_AT_CAPACITY",
    ]);
    for (const f of failed) {
      assert.ok(
        allowedCodes.has(f.body?.error?.code),
        `Unexpected error code: ${JSON.stringify(f.body)}`
      );
    }

    const [acceptedCount, dbOrder, dbRider] = await Promise.all([
      prisma.dispatchOffer.count({ where: { orderId, status: "ACCEPTED" } }),
      prisma.order.findUnique({ where: { id: orderId } }),
      prisma.rider.findUnique({ where: { id: rider.id } }),
    ]);

    assert.equal(acceptedCount, 1);
    assert.equal(dbOrder.riderId, rider.id);
    assert.equal(dbRider.activeOrdersCount, 1);
  } finally {
    stopPinger();
  }
});

test("3) Capacity cap", { timeout: 60000 }, async () => {
  const near = nearForTest(3);
  const ev = await api("POST", "/api/eval/actors", {
    body: { riders: 1, restaurants: 1, customers: 1, near, rider_capacity: 2 },
  });
  assert.equal(ev.status, 201);
  const rider = ev.body.riders[0];
  const restaurant = ev.body.restaurants[0];
  const customer = ev.body.customers[0];

  const stopPinger = startPinger([rider], () => near);
  try {
    const orderIds = await Promise.all(
      Array.from({ length: 4 }, () =>
        makeReadyOrder({ customer, restaurant, near })
      )
    );

    let maxSimultaneousOffers = 0;
    const pollUntil = Date.now() + 15000;
    while (Date.now() < pollUntil) {
      const res = await api("GET", `/api/riders/${rider.id}/offers`, {
        token: rider.token,
      });
      assert.equal(res.status, 200);
      const offers = res.body.offers || [];
      if (offers.length > maxSimultaneousOffers) {
        maxSimultaneousOffers = offers.length;
      }
      if (offers.length > 0) {
        await Promise.all(
          offers.map((o) =>
            api("POST", `/api/riders/${rider.id}/offers/${o.offer_id}/accept`, {
              token: rider.token,
            })
          )
        );
      }
      await sleep(500);
    }

    assert.ok(
      maxSimultaneousOffers <= 2,
      `Observed ${maxSimultaneousOffers} simultaneous offers (> 2)`
    );

    await sleep(15000);

    const [orders, dbRider] = await Promise.all([
      prisma.order.findMany({ where: { id: { in: orderIds } } }),
      prisma.rider.findUnique({ where: { id: rider.id } }),
    ]);

    const assigned = orders.filter((o) => o.riderId === rider.id);
    const unassigned = orders.filter((o) => o.riderId === null);

    assert.equal(assigned.length, 2);
    assert.equal(dbRider.activeOrdersCount, 2);
    assert.equal(unassigned.length, 2);
    for (const o of unassigned) {
      assert.equal(o.status, "READY");
    }
  } finally {
    stopPinger();
  }
});

test(
  "4) Late accept after timeout",
  { timeout: (DISPATCH_OFFER_TTL_SECONDS + 80) * 1000 },
  async () => {
    const near = nearForTest(4);
    const ev = await api("POST", "/api/eval/actors", {
      body: { riders: 2, restaurants: 1, customers: 1, near, rider_capacity: 2 },
    });
    assert.equal(ev.status, 201);
    const [r1, r2] = ev.body.riders;
    const restaurant = ev.body.restaurants[0];
    const customer = ev.body.customers[0];

    const stopPinger = startPinger([r1, r2], (rider) =>
      rider.id === r1.id ? near : { lat: near.lat + 0.01, lng: near.lng }
    );

    try {
      const orderId = await makeReadyOrder({ customer, restaurant, near });

      const offer1 = await waitFor(
        async () => {
          const res = await api("GET", `/api/riders/${r1.id}/offers`, {
            token: r1.token,
          });
          assert.equal(res.status, 200);
          return res.body.offers.find((o) => o.order_id === orderId) ?? null;
        },
        { timeoutMs: 15000, intervalMs: 300 }
      );

      await waitFor(
        async () => {
          const row = await prisma.dispatchOffer.findUnique({
            where: { id: offer1.offer_id },
          });
          return row?.status === "EXPIRED" ? row : null;
        },
        {
          timeoutMs: (DISPATCH_OFFER_TTL_SECONDS + 20) * 1000,
          intervalMs: 1000,
        }
      );

      const offer2 = await waitFor(
        async () => {
          const res = await api("GET", `/api/riders/${r2.id}/offers`, {
            token: r2.token,
          });
          assert.equal(res.status, 200);
          return res.body.offers.find((o) => o.order_id === orderId) ?? null;
        },
        { timeoutMs: 20000, intervalMs: 400 }
      );

      const accept2 = await api(
        "POST",
        `/api/riders/${r2.id}/offers/${offer2.offer_id}/accept`,
        { token: r2.token }
      );
      assert.equal(accept2.status, 200);

      const lateAccept1 = await api(
        "POST",
        `/api/riders/${r1.id}/offers/${offer1.offer_id}/accept`,
        { token: r1.token }
      );
      assert.ok(lateAccept1.status >= 400 && lateAccept1.status < 500);
      assert.ok(
        [
          "OFFER_EXPIRED",
          "OFFER_NOT_ACTIVE",
          "ORDER_ALREADY_ASSIGNED",
        ].includes(lateAccept1.body?.error?.code),
        `Unexpected late accept error: ${JSON.stringify(lateAccept1.body)}`
      );

      const [dbOffer1, dbOffer2, dbOrder, dbR1, dbR2] = await Promise.all([
        prisma.dispatchOffer.findUnique({ where: { id: offer1.offer_id } }),
        prisma.dispatchOffer.findUnique({ where: { id: offer2.offer_id } }),
        prisma.order.findUnique({ where: { id: orderId } }),
        prisma.rider.findUnique({ where: { id: r1.id } }),
        prisma.rider.findUnique({ where: { id: r2.id } }),
      ]);

      assert.equal(dbOffer1.status, "EXPIRED");
      assert.equal(dbOffer2.status, "ACCEPTED");
      assert.equal(dbOrder.riderId, r2.id);
      assert.equal(dbR1.activeOrdersCount, 0);
      assert.equal(dbR2.activeOrdersCount, 1);
    } finally {
      stopPinger();
    }
  }
);

test("5) Parallel multi-order dispatch", { timeout: 120000 }, async () => {
  const near = nearForTest(5);
  const ev = await api("POST", "/api/eval/actors", {
    body: { riders: 10, restaurants: 1, customers: 2, near, rider_capacity: 2 },
  });
  assert.equal(ev.status, 201);
  const riders = ev.body.riders;
  const restaurant = ev.body.restaurants[0];
  const [c1, c2] = ev.body.customers;

  const stopPinger = startPinger(riders, () => near);
  try {
    const orderIds = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        makeReadyOrder({
          customer: idx % 2 === 0 ? c1 : c2,
          restaurant,
          near,
        })
      )
    );

    let done = false;
    const stopLoop = () => {
      done = true;
    };

    const riderLoops = riders.map(async (rider) => {
      while (!done) {
        const res = await api("GET", `/api/riders/${rider.id}/offers`, {
          token: rider.token,
        });
        if (res.status === 200 && res.body.offers?.length > 0) {
          await Promise.all(
            res.body.offers.map((o) =>
              api("POST", `/api/riders/${rider.id}/offers/${o.offer_id}/accept`, {
                token: rider.token,
              })
            )
          );
        }
        await sleep(500);
      }
    });

    await waitFor(
      async () => {
        const unassigned = await prisma.order.count({
          where: { id: { in: orderIds }, riderId: null },
        });
        return unassigned === 0;
      },
      { timeoutMs: 90000, intervalMs: 1000 }
    ).finally(stopLoop);

    await Promise.allSettled(riderLoops);

    const [orders, dbRiders, acceptedOffers, events] = await Promise.all([
      prisma.order.findMany({ where: { id: { in: orderIds } } }),
      prisma.rider.findMany({
        where: { id: { in: riders.map((r) => r.id) } },
      }),
      prisma.dispatchOffer.findMany({
        where: { orderId: { in: orderIds }, status: "ACCEPTED" },
      }),
      prisma.orderEvent.findMany({
        where: {
          orderId: { in: orderIds },
          eventType: { in: ["RIDER_ASSIGNED", "OFFER_CREATED"] },
        },
      }),
    ]);

    // (a) No order has more than 1 ACCEPTED offer
    const acceptedByOrder = new Map();
    for (const offer of acceptedOffers) {
      acceptedByOrder.set(
        offer.orderId,
        (acceptedByOrder.get(offer.orderId) ?? 0) + 1
      );
    }
    for (const oid of orderIds) {
      assert.ok((acceptedByOrder.get(oid) ?? 0) <= 1);
    }

    // (b) All 12 orders have a non-null riderId
    const assignedByRider = new Map();
    for (const o of orders) {
      assert.ok(o.riderId !== null, `Order ${o.id} has null riderId`);
      assignedByRider.set(o.riderId, (assignedByRider.get(o.riderId) ?? 0) + 1);
    }

    // (c) Rider capacity & activeOrdersCount match
    for (const r of dbRiders) {
      const count = assignedByRider.get(r.id) ?? 0;
      assert.ok(count <= r.capacity);
      assert.equal(r.activeOrdersCount, count);
    }

    // (d) Events check
    for (const oid of orderIds) {
      const orderEvs = events.filter((e) => e.orderId === oid);
      const assignedEvs = orderEvs.filter((e) => e.eventType === "RIDER_ASSIGNED");
      const offerCreatedEvs = orderEvs.filter(
        (e) => e.eventType === "OFFER_CREATED"
      );
      assert.equal(assignedEvs.length, 1);
      assert.ok(offerCreatedEvs.length >= 1);
      if (offerCreatedEvs.length > 1) {
        console.warn(
          `[warn] order ${oid} had ${offerCreatedEvs.length} OFFER_CREATED events`
        );
      }
    }
  } finally {
    stopPinger();
  }
});
