# Express / TypeScript backend

The Node API uses PostgreSQL for state and row locks, Redis for sessions, hold throttling, and cross-process WebSocket updates. A separate `worker.ts` process claims transactional outbox jobs, handles refunds and delayed fake-gateway events, and releases expired holds.

## Run locally

From `backend/`:

```sh
npm ci
cp .env.example .env
npm run migrate
npm run seed-demo
npm run dev
```

Provide PostgreSQL and Redis on the configured hosts (`localhost:5432` and `localhost:6379` by default). For the worker, use another terminal and run `npm run build && npm run worker`. `migrate` applies the idempotent `migrations/001_initial.sql` bootstrap under `backend_*` table names.

Demo accounts default to `customer@example.test` / `customer-demo-pass` and `organizer@example.test` / `organizer-demo-pass`. Override the `SEED_*` values for local development and change `SESSION_SECRET` and `PAYMENT_WEBHOOK_SECRET` before deployment. Session cookies are HTTP-only and SameSite=Lax; set `COOKIE_SECURE=1` behind HTTPS.

The API retains the UI's `/api/...` routes and response shapes. The signed gateway callback is `/webhooks/payment/`; its signature is `HMAC-SHA256(secret, timestamp + "." + exact raw request body)` in `X-Signature`, with Unix seconds in `X-Timestamp`. Authenticated browser mutations require the `/api/csrf/` token in `X-CSRFToken`.

## Commands and tests

```sh
npm run build
npm test
npm run compute-answers
npm run seed-large-event -- --bookings 200000 --batch-size 5000
npm run process-outbox
```

`npm test` runs deterministic pricing, refund, lonely-seat/D2, and webhook-signature tests. The PostgreSQL integration test for TC05–TC07 concurrency and duplicate payment/outbox behavior runs when `TEST_DATABASE_URL` points to a disposable real PostgreSQL database:

```sh
TEST_DATABASE_URL=postgresql://user:password@localhost:5432/ticketing_test npm test
```

The integration test creates and removes uniquely named fixture data and runs the same initial migration. It requires PostgreSQL 16 or later; set `DISABLE_REDIS_PUBLISH=1` when Redis is unavailable.
