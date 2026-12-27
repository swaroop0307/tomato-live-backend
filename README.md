# Tomato Live

Backend for food delivery dispatch and the order lifecycle: when food is ready, offer it to a nearby rider, never double-assign, and stream status, location and ETA to the customer.

| Link | URL |
|---|---|
| Live API | `https://tomato-live-backend-p3d6.onrender.com` |
| Health | `https://tomato-live-backend-p3d6.onrender.com/health` |
| Swagger UI | `https://tomato-live-backend-p3d6.onrender.com/docs` (JSON at `/docs/openapi.json`) |
| Surge snapshot | `https://tomato-live-backend-p3d6.onrender.com/api/dispatch/surge` |
| Repository | https://github.com/swaroop0307/tomato-live-backend |

---

## Feature status

| Feature | Status | How it was checked |
|---|---|---|
| M1 Auth and roles | Done | Used by the race tests and simulator (no dedicated test) |
| M2 State machine, idempotency | Done | Race test 1, simulator |
| M3 Rider locations | Done | Simulator (pings); 60 s offline rule has no dedicated test |
| M4 Dispatch | Done | Race tests 2 to 5, simulator. 300 orders in 2 minutes: 300/300 delivered on the live deployment |
| M5 Live tracking, ETA | Done | Simulator SSE sample |
| M6 Signed payments | Done | Used by tests and simulator; forged requests have no dedicated test |
| M7 AI support | Done | No automated test |
| G1 Race tests | Done | 5/5 pass |
| G2 Simulator | Done | 200/200 delivered (run before the latest changes) |
| Bonus: batching, surge, rate limiting | Done | `test:bonus` 6/6 pass |

## Test logins

Demo accounts on the live server. Log in with `POST /api/auth/login`, then send `Authorization: Bearer <token>`.

| Role | Email | Password |
|---|---|---|
| Customer | `demo.customer@tomato.test` | `TomatoDemo@2026` |
| Restaurant | `demo.restaurant@tomato.test` | `TomatoDemo@2026` |
| Rider | `demo.rider@tomato.test` | `TomatoDemo@2026` |
| Admin | `demo.admin@tomato.test` | `TomatoDemo@2026` |

Design, data model and trade-offs: [ARCHITECTURE.md](ARCHITECTURE.md).

---

## 1. Architecture

One deployable Node.js service (plain JavaScript, ESM).

```
Client ──HTTP──> Express 4 ──> PostgreSQL (Neon, Prisma 6.19.3)   orders, offers, events, payments
                    │
                    ├──> Redis   rider GEO + last-seen, Pub/Sub, rate limits, surge cache
                    │
                    └──> BullMQ queue `tomato-dispatch` ──> worker (concurrency 4)
Client <──SSE──── Express <── Redis Pub/Sub
```

- **Dispatch is asynchronous.** The HTTP request only enqueues a job; the worker picks the rider.
- **Postgres is the source of truth** for orders and offers.
- **Location pings write to Redis only** (no Postgres queries).
- **Tracking uses SSE**, fanned out through Redis Pub/Sub.

| Path | Contents |
|---|---|
| `src/app.js`, `src/index.js` | App wiring, `/health`, startup and graceful shutdown |
| `src/constants.js` | Env validation and order state machine |
| `src/routes/`, `src/controllers/` | HTTP layer |
| `src/workers/dispatch.worker.js` | Offers, timeouts, retries, sweeper |
| `src/services/` | Location, ETA, tracking, support, batching, surge |
| `src/middlewares/` | Auth, errors, webhook signature, rate limit |

---

## 2. Requirement coverage

### Mandatory

| ID | Requirement | Implementation |
|---|---|---|
| M1 | Auth and roles | JWT (7 days); `CUSTOMER`, `RESTAURANT`, `RIDER`, `ADMIN`; Zod validation; errors as `{ error: { code, message } }`. `ADMIN` cannot self-register |
| M2 | State machine and idempotency | `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`. Illegal moves return `409`. Optional `version` for optimistic locking. `Idempotency-Key` required on order creation |
| M3 | Rider locations | Redis `GEOADD` + last-seen sorted set. Riders silent for 60 s are excluded and lazily removed |
| M4 | Dispatch | Nearest online rider in radius, 30 s offer, moves on after reject or timeout; a rider can be re-offered after a 60 s cooldown if no never-offered rider is viable. Row locks and conditional updates (section 3) |
| M5 | Live tracking | `GET /api/orders/:id/track` (SSE): snapshot, status and location updates, ETA, 15 s heartbeat |
| M6 | Payments | HMAC-SHA256 webhook, 300 s timestamp window, deduplicated by event id, amount must match. Restaurant cannot accept an unpaid order |
| M7 | AI support | `POST /api/support/ask`: read-only tools bound to one order, delay classifier for ops, template fallback without an LLM |

Customers can cancel only while `PLACED`. Restaurants and admins can cancel from `PLACED`, `ACCEPTED` or `READY`.

### Good to have

| ID | Requirement | Implementation |
|---|---|---|
| G1 | Race tests | `tests/integration/dispatch-races.race.mjs` |
| G2 | Load simulator | `scripts/simulate.mjs` (200 orders, 100 moving riders by default run below) |

### Bonus

| Feature | Implementation |
|---|---|
| Route-aware 2-order batching | `src/services/batching.service.js` |
| Surge-aware assignment | `src/services/surge.service.js`, `GET /api/dispatch/surge` |
| Redis rate limiting | `src/middlewares/rateLimit.middleware.js` |

### Required API contract

| Method | Path |
|---|---|
| POST | `/api/orders` (header `Idempotency-Key`) |
| GET | `/api/orders/:id` |
| POST | `/api/orders/:id/status` |
| GET | `/api/orders/:id/track` (SSE; `?token=` accepted) |
| POST | `/api/riders/:id/location` |
| GET | `/api/riders/:id/offers` |
| POST | `/api/riders/:id/offers/:offerId/accept` |
| POST | `/api/payments/webhook` |
| POST | `/api/support/ask` |
| POST | `/api/eval/actors` (only when `ENABLE_EVAL_HOOKS=true`) |

---

## 3. Engineering highlights

### How double assignment is prevented (M4)

**At offer time** (`tryCreateOffer()`), one short transaction per candidate:

1. Re-check the order is still `READY`, unassigned and without an active offer.
2. Lock the rider row with `SELECT ... FOR UPDATE`.
3. Require `active_orders_count + pending offers < capacity`.

**At accept time**, one transaction with conditional updates:

1. Claim the offer only if it is still `PENDING` and unexpired.
2. Increment the rider only if `active_orders_count < capacity`.
3. Assign the order only if it is `READY` with no rider.

If any step fails, the whole transaction rolls back. `prisma/constraints.sql` adds a capacity check and unique indexes as a database-level backstop.

### A rider accepts after the timeout

The conditional claim matches no row, so the API returns `409 OFFER_EXPIRED`. The order is unaffected and continues to the next rider.

### How location writes scale

Each ping is one Redis pipeline (`GEOADD`, `ZADD`, `HSET`, `EXPIRE`) with no Postgres writes. In the 200-order run: 8,382 pings, 0 errors, p50/p95/max 72 / 244 / 989 ms.

### Recovery from stuck orders

With no rider available, the worker retries 6 times at 5 s intervals, then marks the order `EXHAUSTED`. A sweeper runs every 10 s and re-queues `EXHAUSTED` orders, plus `UNASSIGNED` orders that have been `READY` for over 60 s.

### Load diagnosis (G2)

- **Seeding failed** with `P2028` because of one large `$transaction` in the eval controller. Replaced with a bounded pool of 10.
- **Pool exhaustion.** SQL round trip from Hyderabad to Neon Singapore was 439–769 ms warm (4,608 ms cold). 100 riders polling offers gave about 100 req/s; by Little's Law, `100 × 0.45 = 45` concurrent connections, above Prisma's default pool of 33. Run 1 returned 20 HTTP 500s.
- **A longer wait made it worse.** `maxWait: 20000` led to congestion collapse in run 2 (942 HTTP 500s). Safety invariants still held.

Fixes:

1. Transaction options lowered to `maxWait: 10000`, `timeout: 15000` so stalls fail fast.
2. Five sequential reads before offering batched into two round trips with `Promise.all`.
3. Simulator: chunked seeding, warm-up pings, explicit timeouts, slower jittered offer polling (default 3 s), no polling when a rider is full.

**Rejected trade-off:** caching "no offers" in Redis. Offers inserted directly into Postgres (as the race tests do) would be missed.

### Bonus 1: route-aware batching

A busy rider with spare capacity is considered only if the new order fits the current route (Haversine, in memory).

| Rider | Score (lower wins) |
|---|---|
| Idle | `distanceKm` |
| Busy, route fits | `distanceKm + detourKm × 0.5 + 0.5` |
| Busy, pickup too far or detour too long | Skipped |

Active orders are loaded in the same parallel round trip as rider data. Capacity is still enforced under the row lock. Offer events record `batched`, `existingOrderId`, `pickupDistKm` and `detourKm`.

### Bonus 2: surge-aware assignment

`demandRatio = unassigned READY orders / online riders`, cached in Redis for 5 s (`?fresh=true` bypasses it).

| Level | Ratio | Multiplier | Radius | Max pickup / detour |
|---|---|---|---|---|
| `LOW` | < 0.5 | 1.0x | 5 km | 2.5 / 2.5 km |
| `NORMAL` | 0.5 to < 1.0 | 1.0x | 5 km | 2.5 / 2.5 km |
| `HIGH` | 1.0 to < 2.0 | 1.5x | 8 km | 3.5 / 4.0 km |
| `SURGE` | ≥ 2.0 | 2.0x | 10 km | 4.5 / 5.0 km |

Surge widens the search radius and batching limits. The multiplier is reported and logged; it does not change the order total.

### Bonus 3: rate limiting

Fixed window in one atomic Lua script (`INCR`, `PEXPIRE`, `PTTL`). Returns `429 RATE_LIMIT_EXCEEDED` with `Retry-After` and `X-RateLimit-*` headers. Fails open if Redis errors.

| Bucket | Limit per minute | Keyed by |
|---|---|---|
| `auth` | 30 | IP |
| `orders-create` | 300 | User |
| `support-ask` | 20 | User |
| `rider-location` | 60 | Authenticated user |
| `rider-offers` | 180 | Authenticated user |

`trust proxy` is set to 1, so the `auth` limit uses the client IP behind one proxy hop.

---

## 4. Benchmarks and test evidence

Recorded from development runs against Neon Singapore, from a machine in Hyderabad. The G1 and bonus results include the proxy, rider-limit and re-offer changes; the G2 simulator runs predate them.

### G1: `npm run test:races` (5/5 pass, 127.23 s)

| Test | Result | Time |
|---|---|---|
| Idempotent creation race | Pass | 6.13 s |
| Parallel accept race | Pass | 12.62 s |
| Capacity cap | Pass | 38.95 s |
| Late accept after offer timeout | Pass | 45.34 s |
| Parallel multi-order dispatch | Pass | 21.35 s |

### G2: `scripts/simulate.mjs`

| Metric | Full run | Regression run after bonus features |
|---|---|---|
| Orders delivered | 200/200 (`failed=0`) | 50/50 (`failed=0`) |
| Riders / restaurants / customers | 100 / 15 / 50 | 30 / 8 / 20 |
| HTTP 4xx/5xx | 0 | 0 |
| Location pings (errors) | 8,382 (0) | 528 (0) |
| SSE sample | 5/5 streams, 37 events | 5/5 streams, 37 events |
| Duplicate accepts / capacity breaches / missing assignment events | 0 / 0 / 0 | 0 / 0 / 0 |

Dispatch latency in the full run (`READY → accepted`) was p50/p95/max 99.8 / 202.8 / 275.9 s. The likely main cause is the ~450 ms round trip per query between India and Singapore. The later live run in Singapore (below) was much faster.

### Live deployment run: 300 orders in 2 minutes

`scripts/simulate.mjs --orders=300 --pace-ms=120000` against the Render deployment (Singapore), with the simulator running from India.

| Metric | Result |
|---|---|
| Orders delivered | 300/300 (`failed=0`) |
| HTTP 4xx/5xx | 0 |
| Location pings (errors) | 4,485 (0), p50/p95/max 391 / 764 / 1,774 ms |
| Dispatch latency (`READY → accepted`) p50/p95/max | 25.8 / 49.9 / 103.7 s |
| SSE sample | 5/5 streams, 35 events |
| Duplicate accepts / capacity breaches / missing assignment events | 0 / 0 / 0 |

### Bonus: `npm run test:bonus` (6/6 pass)

| Check | Result |
|---|---|
| `UNIT_BATCHING_AND_SURGE` | Pass |
| `LIVE_BATCHING` | Pass (`batched=true`, `detourKm=0.33`, `surge=LOW`) |
| `LIVE_SURGE_ENDPOINT` | Pass (`LOW`, 1.0x, 5 km, ratio 0.09) |
| `LIVE_RATE_LIMIT` | Pass (20 accepted, 4 limited, `Retry-After: 60`) |
| `LIVE_RIDER_LIMIT_ISOLATION` | Pass (another rider's 403s did not use up the limit) |
| `LIVE_REOFFER_AFTER_COOLDOWN` | Pass (new offer after cooldown, 1 pending) |

---

## 5. Quickstart

Needs Node.js, PostgreSQL and Redis.

```bash
git clone https://github.com/swaroop0307/tomato-live-backend
cd tomato-live-backend
npm install
cp .env.sample .env        # fill in the values
npm run prisma:generate
npx prisma migrate deploy
npx prisma db execute --file prisma/constraints.sql --schema prisma/schema.prisma
npm start                  # or: npm run dev
```

The `db execute` step is required: the constraints are not part of the migration.

### Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | required | Pooled Postgres URL |
| `DIRECT_URL` | none | Direct URL, used for migrations |
| `REDIS_URL` | required | Redis connection |
| `JWT_SECRET` | required | Signs tokens |
| `PAYMENT_WEBHOOK_SECRET` | none | Webhook HMAC secret. The evaluation tests expect `whsec_aiopen_r2_test` |
| `ENABLE_EVAL_HOOKS` | `false` | Exposes `POST /api/eval/actors` |
| `PORT` | `3000` | HTTP port |
| `NODE_ENV` | `development` | Environment |
| `DISPATCH_RADIUS_KM` | `5` | Base search radius |
| `DISPATCH_OFFER_TTL_SECONDS` | `30` | Time to accept an offer |
| `RIDER_OFFLINE_SECONDS` | `60` | Silence before a rider is offline |
| `DISPATCH_MAX_NO_RIDER_RETRIES` | `6` | Retries when no rider is found |
| `DISPATCH_NO_RIDER_RETRY_MS` | `5000` | Delay between retries |
| `DISPATCH_REOFFER_COOLDOWN_SECONDS` | `60` | Cooldown before re-offering a `REJECTED` or `EXPIRED` rider when no never-offered rider is available |
| `DISPATCH_SWEEP_INTERVAL_MS` | `10000` | Sweeper interval |
| `DISPATCH_SWEEP_STALE_MS` | `60000` | Age at which an unassigned order is re-queued |
| `DISPATCH_SURGE_CACHE_MS` | `5000` | Surge cache lifetime |
| `RATE_LIMIT_ENABLED` | `true` | Turns rate limiting on or off |
| `GEMINI_API_KEY` | none | Enables LLM answers in support |
| `GEMINI_MODEL` | `gemini-2.5-flash` | Gemini model |

### Deployment notes

- Deploy in `ap-southeast-1`, next to the database.
- With Neon's pooler, use `sslmode=require&pgbouncer=true&connect_timeout=30`. For a 1 vCPU container, add `connection_limit=15&pool_timeout=20`.
- Use Redis with `noeviction` so BullMQ job data is never evicted.

### Run the tests

The server must be running, with the same `.env` available to the scripts. Set `ENABLE_EVAL_HOOKS=true`.

```bash
npm run test:races
npm run test:bonus
node scripts/simulate.mjs --drain-ms=240000

# Short regression run
node scripts/simulate.mjs --orders=50 --riders=30 --restaurants=8 --customers=20 --pace-ms=30000 --drain-ms=120000
```

---

## 6. Quick API and SSE demo

```bash
BASE=https://tomato-live-backend-p3d6.onrender.com

curl $BASE/health
# {"status":"ok","checks":{"postgres":true,"redis":true}}

curl "$BASE/api/dispatch/surge?fresh=true"

# Create test actors (eval hooks enabled)
curl -X POST $BASE/api/eval/actors -H 'Content-Type: application/json' \
  -d '{"riders":1,"restaurants":1,"customers":1,"near":{"lat":17.385,"lng":78.4867},"rider_capacity":2}'

# Live tracking for an order (-N keeps the stream open)
curl -N -H "Authorization: Bearer <CUSTOMER_TOKEN>" $BASE/api/orders/<ORDER_ID>/track
```

---

## 7. Trade-offs and known limitations

| Area | Current behaviour | Next step |
|---|---|---|
| Surge scope | One global ratio | Partition by geohash or zone |
| Batching above capacity 2 | Detour checked against one active order only | Multi-stop insertion |
| Rate limit algorithm | Fixed window: low memory, one round trip, allows bursts at window edges | Sliding window or token bucket |
| Limiter failure | Fails open so a Redis error never blocks orders | Alerting |
| Surge endpoint | Public, and `?fresh=true` bypasses the cache | Require auth or remove the flag |
| Redis eviction | Development Redis uses `volatile-lru` | `noeviction` in production |

---

## 8. AI usage log

| Where | Who | How it was checked |
|---|---|---|
| Code structure and core logic decisions | Me | Race tests, simulator |
| Writing most of the code | Gemini | Race tests, simulator |
| Code review: proxy, rider rate limit and re-offer problems | Claude | `test:races`, `test:bonus` |
| README and ARCHITECTURE drafts | Claude | Compared with the code |
| Inside the product: support answers | Gemini (optional) | Status guard with template fallback |
