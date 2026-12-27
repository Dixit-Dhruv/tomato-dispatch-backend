# Tomato Dispatch Architecture

## System diagram

```mermaid
flowchart LR
  C[Customer] -->|JWT/HTTP| API[Fastify API]
  R[Restaurant] -->|JWT/HTTP| API
  DR[Rider] -->|JWT/HTTP| API
  API --> DB[(PostgreSQL)]
  API -->|GEO + pub/sub| Redis[(Redis)]
  API -->|enqueue dispatch| Queue[BullMQ]
  Worker[Dispatch Workers] --> Queue
  Worker --> DB
  Worker --> Redis
  API -->|SSE subscribe| Tracking[Realtime tracking]
  Tracking --> Redis
  Payment[Mock payment provider] -->|signed webhook| API
```

## Modules

- `src/server.ts`: HTTP process, Swagger, auth, lifecycle, shutdown
- `src/routes.ts`: required API routes and role checks
- `src/dispatch.ts`: Redis GEO lookup, offers, expiry, worker processing
- `src/queues.ts`: BullMQ queue definitions
- `src/tracking.ts`: Redis pub/sub snapshots and SSE event payloads
- `src/domain.ts`: transitions and request/ETA helpers
- `src/migrations/001_initial.sql`: persistent tables and constraints

## Data model

PostgreSQL is authoritative for actors, restaurants, riders, orders, order
events, idempotency keys, payment events, dispatch attempts, and offers.
Redis GEO stores only the latest rider positions and HSET metadata stores the
last ping timestamp. Redis pub/sub is ephemeral and does not replay missed
events; SSE clients reconnect and receive a PostgreSQL/Redis snapshot.

Key safety constraints:

- Idempotency is `(actor_id, key)` with a canonical request hash.
- Payment event IDs are unique.
- Active assignments are updated transactionally.
- Only one pending offer can exist per order through a partial unique index.
- Rider capacity is checked in a locked rider transaction.
- State transitions are validated before each persisted update.

## Dispatch and race safety

The READY HTTP transition only enqueues work. Workers query PostgreSQL for a
ready, unassigned order and Redis GEO for fresh nearby riders. For each rider,
the transaction locks the order and rider, records a dispatch attempt, reserves
one rider slot, and creates a pending offer.

The accept transaction locks the offer and order, checks status and expiry,
checks active assigned orders against capacity, and atomically:

1. Accepts the offer.
2. Converts the reservation to an active assignment.
3. Assigns the rider to the order.
4. Writes an order event.

Only one pending offer can exist per order. A second acceptance either finds
another offer status or loses the order-lock race. An acceptance after 30
seconds is rejected. BullMQ is a retry mechanism, not the source of truth.

## Location writes

Rider pings run Lua-style Redis operations: the latest timestamp is compared,
GEOADD updates the location atomically, and HSET updates metadata. Duplicate or
stale timestamp values cannot move a rider backwards. Dispatch excludes riders
whose timestamp is older than 60 seconds. Each write is one GEO/hash operation
and avoids an ever-growing location-history table.

At high scale, Redis/GEO capacity and Redis cluster sharding must be provisioned
for the city-wide rider population and write rate. PostgreSQL remains the
authoritative record for assignments.

## Payments

The API verifies a versioned HMAC with the timestamp, raw body, constant-time
comparison, and a configurable freshness window. Provider event IDs are unique.
The transaction validates order and amount before marking payment succeeded.
Only a successful payment permits the restaurant to move the order to ACCEPTED.

## Tracking and ETA

SSE is restricted by order ownership or actor assignment. It sends an initial
snapshot and publishes status/location updates to Redis pub/sub. ETA is
`distance to delivery / 25 km/h`, rounded up to minutes; it is labeled as an
estimate and omitted when rider location is unavailable.

## Scaling and trade-offs

- BullMQ supports multiple worker replicas; jobs are idempotent.
- PostgreSQL connection and offer indexes should be tuned under load.
- Dispatch radius and offer timeout are environment-configurable.
- Expired offers are enqueued by a separate delayed queue. An unavailable
  expiry worker may leave a stale pending offer until replay/expiry recovery;
  acceptance still rejects it by database timestamp.
- The one deployable includes API and worker entrypoints, but workers should
  run separately in production.
- The mock ETA does not calculate road traffic or routing.

## Deployment

The multi-stage Dockerfile compiles TypeScript, copies the SQL migration into
the runtime image, then removes development dependencies. The Render Blueprint
deploys that image as separate API and queue-worker services, with managed
PostgreSQL and private, persistent Redis. The API runs the compiled migration
before deployment; `/ready` checks PostgreSQL and Redis. Render plans in the
Blueprint are paid plans, which avoids relying on an expiring free database.
