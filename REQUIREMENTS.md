# Tomato Dispatch Backend — Requirements

## 1. Goal and scope

Build a backend for a single-city food-delivery service handling approximately
50,000 orders per day. When an order is ready, the system should find and offer
it to a nearby available rider within seconds. Assignment must remain correct
under concurrent dispatch and acceptance. Customers must be able to follow the
rider and see a changing ETA.

The API and backend are the deliverable; a frontend is optional. The service may
be a single deployable with clearly separated modules.

## 2. Actors and authorization

The system has four roles:

- **Customer:** create orders, view their orders, and subscribe to tracking.
- **Restaurant:** view/manage its orders and advance permitted order states.
- **Rider:** publish location, view offers, and accept their own offers.
- **Admin/operations:** access operational functions, including delay
  classification as appropriate.

Use JWT authentication for protected endpoints. Enforce ownership and role
checks on every operation; an authenticated user must not access another
customer's order, another rider's offers, or another restaurant's orders.
Validate request bodies, path parameters, headers, and query parameters.

Return errors in one consistent JSON format with an appropriate HTTP status.
Do not expose secrets, stack traces, or internal implementation details.

## 3. Required API contract

All required routes use the `/api` prefix. Document the API with OpenAPI at
`/docs`.

| Method and path | Purpose and required behavior |
|---|---|
| `POST /api/orders` | Create an order. Require an `Idempotency-Key`; retries with the same key and caller must not create duplicate orders. |
| `POST /api/orders/:id/status` | Advance or cancel an order only through legal state transitions. Enforce caller role/ownership. |
| `POST /api/riders/:id/location` | Ingest an authenticated rider's latest location, timestamp, and any required accuracy metadata. |
| `POST /api/riders/:id/offers/:offerId/accept` | Accept a still-valid offer atomically, subject to rider capacity and order availability. |
| `GET /api/riders/:id/offers` | Return that rider's offers in the exact shape specified under Test hooks. |
| `GET /api/orders/:id` | Return an authorized order, including at least `id`, `status`, and `total`. |
| `GET /api/orders/:id/track` | Provide authenticated server-sent events (SSE) for live order tracking. |
| `POST /api/payments/webhook` | Verify and process signed payment events idempotently. |
| `POST /api/support/ask` | Answer supported delivery questions using tools backed by actual order data. |
| `POST /api/eval/actors` | Optional test setup endpoint; enable only with an explicit deployment environment flag. |

The SSE stream should publish relevant order-status and rider-location updates,
including an ETA. Document authentication, event names/payloads, reconnection
behavior, and the tracking URL in the README.

## 4. Order lifecycle, payment, and idempotency

### State machine

The normal lifecycle is:

`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`

- Reject illegal, skipped, or backwards transitions with the common error
  format.
- The order cannot be accepted until its payment has succeeded.
- Only the restaurant (or an authorized admin) can perform restaurant
  transitions; only the assigned rider (or an authorized admin) can mark
  pickup/delivery.
- Define and enforce cancellation eligibility, actor permissions, and effects
  on outstanding offers/assignments. Record state changes with timestamps.
- Repeated requests that have already been applied should not cause duplicate
  side effects.

### Order creation

Require an `Idempotency-Key` on order creation. Scope keys to the authenticated
caller, persist the key with the result, and return the original result for a
retry. Reject reuse of the same key with a materially different request.

### Payment webhook

The mock payment provider sends:

```json
{
  "id": "provider-event-id",
  "type": "payment.succeeded",
  "data": {
    "order_id": "order-id",
    "amount": 1234
  }
}
```

Verify `X-Signature` in the exact format
`t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Read the
unmodified request bytes for signature verification, use a configurable
webhook secret, and reject invalid, stale, or malformed signatures. Persist
provider event IDs and process a successful event at most once. Duplicate
delivery must not repeat effects; an invalid or replayed event must not change
an order's payment or lifecycle state. Verify that the order and amount match
before marking payment successful.

For the evaluation deployment, set the webhook secret to
`whsec_aiopen_r2_test`; never commit it to the repository.

## 5. Rider locations and availability

- Accept frequent location pings (expected every 5 seconds) and store the
  latest location in a store suited to frequent writes and nearby searches,
  such as Redis GEO or PostGIS.
- Keep historical location retention bounded; do not make dispatch scan an
  unbounded ping history.
- A rider with no fresh ping for 60 seconds is offline and is not eligible for
  dispatch.
- Validate coordinates and timestamps; prevent stale/out-of-order pings from
  overwriting newer positions.
- Secure location ingestion so a rider can only update their own location.

## 6. Asynchronous dispatch and capacity safety

Dispatch is queue-driven and must never run synchronously in the order/status
HTTP request. A READY transition enqueues dispatch work. The worker:

1. Finds nearby, online, available riders within a configured radius.
2. Ranks eligible candidates by distance (nearest first).
3. Creates a time-limited offer for a candidate; the rider has 30 seconds to
   accept.
4. If the offer expires or is declined, makes the next eligible offer.
5. Stops when the order is assigned or no eligible riders remain, and exposes
   a retry/operations path for unassigned work.

Concurrency invariants:

- At most one rider is assigned to an order.
- An offer is not itself an assignment; only one valid acceptance may win.
- A rider may not exceed their carrying capacity. Reserve capacity atomically
  while offers/acceptances race, and release it on expiry, cancellation, or
  delivery as applicable.
- An expired offer cannot be accepted. A late acceptance must fail without
  changing order assignment or rider capacity.
- Duplicate queue messages and worker retries must be safe.

Use database transactions, conditional updates, unique constraints, or an
equivalent atomic mechanism. Do not rely only on in-process locks.

## 7. Live tracking and ETA

Customers can subscribe to their order's SSE stream and receive rider
coordinates, order status, and an ETA that changes as location and progress
change. Restrict subscriptions to the order's authorized customer (and any
explicitly permitted operational roles). Handle disconnects and reconnects
without corrupting order state. ETA must be derived from available route/
distance and progress data and must be identified as an estimate; it must not
be fabricated when required data is unavailable.

## 8. AI-assisted customer support and operations

`POST /api/support/ask` must support at least:

- **“Where is my order?”** — look up the caller's actual order and report its
  stored status and, when available, current rider location/ETA.
- **“Why is it late?”** — use actual order timestamps, dispatch/offer history,
  location freshness, and delivery progress to explain evidence-backed delay
  factors. If the data does not support a reason, say that the reason is
  unknown rather than inventing one.

Implement these as explicit tool calls over authorized order/dispatch data.
The AI must not invent order state, rider position, ETA, or delay causes.
Provide an operations classification of delay reasons based on recorded data
(for example: no eligible rider, offer timeout, stale rider location, or
delivery progress); preserve an unknown/other outcome when evidence is
insufficient.

## 9. Exact evaluation hooks

Keep these routes, names, and response fields exactly:

### Actor setup

`POST /api/eval/actors`, enabled only by an environment flag on the deployment.

Request:

```json
{
  "riders": 2,
  "restaurants": 1,
  "customers": 1,
  "near": { "lat": 37.7749, "lng": -122.4194 },
  "rider_capacity": 2
}
```

Response shape:

```json
{
  "riders": [{ "id": "…", "token": "…", "capacity": 2 }],
  "restaurants": [{ "id": "…", "token": "…" }],
  "customers": [{ "id": "…", "token": "…" }]
}
```

The exact generated values may vary. Tokens must authenticate as the returned
actor and role. Seed riders near the supplied coordinates.

### Rider offers

`GET /api/riders/:id/offers` returns:

```json
{
  "offers": [{ "offer_id": "…", "order_id": "…" }]
}
```

### Order response

Order JSON includes `id`, `status`, and `total`.

### Evaluation webhook secret

Configure the deployment secret as `whsec_aiopen_r2_test` for signed test
events; provide it through environment configuration, never source control.

## 10. Scale, reliability, and operational behavior

- Design for 50,000 orders/day in one city, with a dispatch test of 100 riders
  and 300 orders over two minutes and zero double assignments.
- Keep HTTP request handling independent from queue processing.
- Make queue consumers idempotent and bound retries; surface exhausted work
  for operator action rather than silently dropping it.
- Use indexes and bounded queries for active orders, offers, rider capacity,
  and location lookups.
- Define health/readiness behavior, structured logs, and useful operational
  metrics (dispatch latency, offer expiry, assignment failures, stale riders,
  queue depth, and tracking connections).
- Rate limiting is optional but recommended, especially for location,
  authentication, and support endpoints.
- Keep secrets and production configuration outside source control.

## 11. Good-to-have and bonus

### Good to have

- Integration tests that race dispatch workers and rider acceptances and prove
  the assignment/capacity invariants.
- A simulator that creates 200 orders and 100 moving riders.

### Bonus

- Batch up to two orders on one route for one rider without violating capacity
  or per-order assignment invariants.
- Surge-aware assignment.
- Rate limiting.

Treat these as optional; the mandatory invariants and API contract take
priority.

## 12. Documentation and deployment deliverables

`README.md` should include:

- Local setup, run, migration, and test instructions.
- An `.env.example` listing required configuration with safe placeholders.
- Test/evaluation logins or actor-setup instructions.
- Implemented, partial, and not-yet-implemented feature status.
- API docs link and tracking/SSE usage.
- Deployment instructions and the required evaluation environment settings.
- An AI usage log.

`ARCHITECTURE.md` should include:

- A diagram of API, database/location store, queue/dispatch worker, payment
  webhook, and realtime gateway.
- Data model and key constraints/indexes.
- Dispatch and acceptance race-safety strategy.
- Location write/query approach, offline detection, and scaling trade-offs.
- Payment signature, freshness, and idempotency handling.
- Known limitations and trade-offs.

The submission repository must be public and created after the brief unlocks.
The deployed link must work unauthenticated for its intended test flow and stay
available through 31 January. Keep commits distributed across the build period,
and do not expose secrets in source or repository history.

## 13. Acceptance checklist

- [ ] Role-based JWT auth, validation, ownership enforcement, and consistent errors.
- [ ] Required routes exist with exact evaluation hooks and response fields.
- [ ] Order idempotency and legal lifecycle/payment rules are enforced.
- [ ] Location updates are efficient; stale riders become ineligible after 60 seconds.
- [ ] READY orders enter asynchronous dispatch and offers expire after 30 seconds.
- [ ] Parallel dispatch/acceptance cannot double-assign orders or exceed capacity.
- [ ] SSE reports authorized live status, rider location, and data-backed ETA.
- [ ] Webhook signatures, freshness, amount/order matching, and event idempotency are verified.
- [ ] Support responses and delay classifications are grounded in actual data.
- [ ] `/docs`, README, ARCHITECTURE, tests, and deployment configuration are available.

## 14. Decisions to settle during implementation

The brief does not prescribe a language/framework, database/queue products,
dispatch radius, cancellation cutoff, ETA/routing provider, offer retry limit,
or exact webhook timestamp tolerance. Choose and document these before relying
on them; make safety-related limits configurable where appropriate.
