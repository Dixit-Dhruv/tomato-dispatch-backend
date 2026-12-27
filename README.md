# Tomato Dispatch Backend

A TypeScript/Fastify backend for order creation, signed payments, asynchronous
rider dispatch, live tracking, and grounded order support.

## Features

- JWT roles: customer, restaurant, rider, and admin
- Consistent JSON error responses and OpenAPI at `/docs`
- PostgreSQL state machine and idempotent order creation
- Redis GEO rider locations with 60-second freshness checks
- BullMQ/Redis asynchronous dispatch and 30-second offers
- Transaction-guarded acceptance and rider capacity
- SSE live order tracking with ETA
- Idempotent, signed payment webhooks
- Grounded support answers backed by order and offer records
- Evaluation actor setup hook

## Prerequisites

- Node.js 22 or later
- Docker and Docker Compose
- PostgreSQL 17 and Redis 7, or the provided containers
- The Compose PostgreSQL container listens on host port `5433` by default to
  avoid colliding with a local PostgreSQL service.

## Local setup

```bash
docker compose up -d postgres redis
npm install
cp .env.example .env
npm run migrate
npm run dev
npm run dev:worker
```

The API listens on `http://localhost:3000`. OpenAPI is at
`http://localhost:3000/docs`.

In another terminal, run `npm run build` for a production build and:

```bash
npm start
npm run start:worker
```

Both `npm start` and `npm run start:worker` can run in separate processes or
instances. Production deployments should run PostgreSQL, Redis, the API, and
worker processes independently.

## Environment

See [`.env.example`](.env.example). Do not commit `.env` or real secrets.

The evaluation deployment should set:

- `EVAL_ACTORS_ENABLED=true`
- `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`
- `JWT_SECRET` to a random secret of at least 32 characters
- `DATABASE_URL` and `REDIS_URL`

## Test actors

With actor setup enabled:

```bash
curl -X POST http://localhost:3000/api/eval/actors \
  -H 'content-type: application/json' \
  -d '{"riders":2,"restaurants":1,"customers":1,"near":{"lat":37.7749,"lng":-122.4194},"rider_capacity":2}'
```

The response contains JWT bearer tokens for each generated actor.

## API and SSE

Protected routes expect `Authorization: Bearer <token>`.

Required routes:

- `POST /api/orders`
- `POST /api/orders/:id/status`
- `POST /api/riders/:id/location`
- `POST /api/riders/:id/offers/:offerId/accept`
- `GET /api/riders/:id/offers`
- `GET /api/orders/:id`
- `GET /api/orders/:id/track`
- `POST /api/payments/webhook`
- `POST /api/support/ask`

Create an order:

```bash
curl -X POST http://localhost:3000/api/orders \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H "Idempotency-Key: first-order" \
  -H 'content-type: application/json' \
  -d '{"restaurant_id":"<id>","total":1200,"lat":37.775,"lng":-122.418}'
```

Track an order with SSE:

```bash
curl -N -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  "http://localhost:3000/api/orders/<order-id>/track"
```

The stream sends `tracking` events containing status/location/ETA fields and
15-second heartbeat comments. Reconnect; state is stored in PostgreSQL/Redis
rather than in the SSE connection.

For the support endpoint:

```bash
curl -X POST http://localhost:3000/api/support/ask \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"order_id":"<order-id>","question":"Where is my order?"}'
```

Supported grounded questions cover "where is my order?" and "why is it late?".
Unknown or unsupported values are returned as unknown rather than invented.

## Payment webhook

Send the raw JSON body, a Unix timestamp, and:

`X-Signature: t=<unix>,v1=<HMAC-SHA256(secret, "<unix>.<raw body>")>`

The HMAC is checked with timing-safe comparison. Events are 5 minutes old at
most by default. Provider event IDs and order/amount checks provide replay
protection and idempotency.

## Tests

```bash
npm test
npm run build
npm audit --omit=dev
docker compose up -d postgres redis
npm run migrate
```

## Health

- `GET /health` confirms process liveness.
- `GET /ready` confirms process readiness; in production, add dependency checks
  to readiness as infrastructure requires.

## AI usage log

AI assistance was used to generate the initial project structure and TypeScript
implementation. Core state, payment, dispatch, authorization, and tracking
behavior are implemented and reviewed in the repository.

## Deployment

The repository includes a Dockerfile and a Render Blueprint (`render.yaml`)
that creates the API, background worker, PostgreSQL, and private Redis
services. To deploy:

1. In Render, create a Blueprint from this GitHub repository and review the
   resources and plans in `render.yaml`.
2. Supply `PAYMENT_WEBHOOK_SECRET` as `whsec_aiopen_r2_test` when prompted.
3. Confirm the database and Redis plans fit your budget. The Blueprint selects
   paid plans so the database does not expire after a free trial and Redis can
   persist queue state.
4. Deploy. The API service applies migrations before deployment and exposes
   `/docs`, `/api/*`, `/health`, and `/ready` over HTTPS.
5. Use the API service's `onrender.com` URL as the live link. Keep both the web
   service and worker running, and keep `EVAL_ACTORS_ENABLED=true` for the
   evaluation.

The worker is a separate process; dispatch cannot work if it is stopped. The
evaluation webhook secret is intentionally a configured deployment value, not
a `.env` or source-control secret.
