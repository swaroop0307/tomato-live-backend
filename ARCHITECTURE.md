# Architecture

## Diagram

```mermaid
flowchart LR
  C[Customer] -->|orders, SSE| API
  R[Restaurant] -->|accept, ready| API
  D[Rider] -->|pings, offers| API
  P[Payment provider] -->|signed webhook| API
  subgraph Service[One Node.js service]
    API[Express API]
    W[Dispatch worker]
  end
  API --> PG[(PostgreSQL)]
  API --> RD[(Redis)]
  API -->|enqueue job| Q[[BullMQ queue]]
  Q --> W
  W --> PG
  W --> RD
  API -.optional.-> G[Gemini]
```

## Dispatch flow

```mermaid
flowchart TD
  A[Order READY] --> B[Find online riders nearby]
  B --> C{Viable rider?}
  C -->|No| E[Retry 6 times, 5 s apart]
  E --> B
  E -->|All retries fail| F[EXHAUSTED]
  F -->|Sweeper, every 10 s| B
  C -->|Yes| G[Lock rider, create 30 s offer]
  G -->|Accept| H[Assigned]
  G -->|Reject or timeout| B
```

## Data model

```mermaid
erDiagram
  User ||--o| Restaurant : is
  User ||--o| Rider : is
  User ||--o{ Order : places
  User ||--o{ IdempotencyKey : owns
  Restaurant ||--o{ Order : receives
  Rider |o--o{ Order : delivers
  Order ||--o{ DispatchOffer : has
  Rider ||--o{ DispatchOffer : gets
  Order ||--o{ PaymentEvent : has
  Order ||--o{ OrderEvent : logs
  Order |o--o{ IdempotencyKey : created_by
```

| Table | Important fields |
|---|---|
| `users` | email (unique), password hash, role |
| `restaurants` | location |
| `riders` | capacity, active orders count |
| `orders` | status, payment status, dispatch status, total, version |
| `dispatch_offers` | status, attempt number, expiry |
| `payment_events` | event id (primary key) |
| `order_events` | audit trail |
| `idempotency_keys` | key, request hash, stored response |

Redis holds rider positions, last-seen times, queue jobs, tracking messages, rate-limit counters and the surge cache.

## Trade-offs

| Decision | Why | Cost |
|---|---|---|
| One deployable | Simple to run and deploy | API and worker scale together |
| Queue for dispatch | The request returns without waiting for a rider | Needs Redis |
| One offer at a time | No riders racing for one order | Slower when riders ignore offers |
| Row lock on the rider | Capacity stays correct in parallel | Offers to one rider run one at a time |
| Locations only in Redis | No database write per ping | Lost positions return only with the next ping |
| SSE, not WebSocket | Tracking is one-way | Client cannot send on the same channel |
| Postgres is the source of truth for offers | Always correct | More reads from polling |
| Rules classify delays, not the AI | Repeatable and testable | Less flexible |

## Known gaps

- The order row is not locked when an offer is created, so two parallel jobs for one order could create two pending offers. Only one can be accepted.
- Orders left in `OFFERING` after a lost queue job are not picked up by the sweeper.
- ETA uses straight-line distance with a road factor, not real roads or traffic.
