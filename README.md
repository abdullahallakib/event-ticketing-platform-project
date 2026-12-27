# Winterstage — live event ticketing

A strict TypeScript Next.js web app and Express API backed by PostgreSQL and Redis. The API enforces seat holds, pricing, payment webhooks, refunds, organizer reporting, and authenticated live seat updates. No real payment provider or card data is used.

## Run with Docker Compose

1. Install Docker Engine and the Docker Compose plugin.
2. Optionally copy `.env.example` to `.env` and set strong local secrets/passwords.
3. Run `docker compose up --build` from this folder.
4. Open [http://localhost:8080](http://localhost:8080).

Compose starts PostgreSQL, Redis, the Node API, a separate background worker, and the static Next.js web app. On startup the API applies the PostgreSQL migration and idempotently seeds the demo event. PostgreSQL is required; SQLite is not supported.

Seeded development accounts:

| Role | Email | Password |
|---|---|---|
| Customer | `customer@example.test` | `customer-demo-pass` |
| Organizer | `organizer@example.test` | `organizer-demo-pass` |

Sign in as the organizer to see the **Dashboard** tab; sign out and use the customer account to book seats. The fake payment interface never asks for card information. To run locally without Compose, start PostgreSQL and Redis, set the backend variables in `backend/.env.example`, then use `npm --prefix backend run migrate`, `npm --prefix backend run seed-demo`, and `npm --prefix backend run dev`; separately run the frontend with `npm --prefix frontend run dev`.

## Commands

Run the backend tests, frontend typecheck/build, and the PostgreSQL acceptance tests with one command:

```sh
npm test
```

This command requires Docker access; if Docker is restricted to sudo, it asks for sudo permission only for the acceptance-test container. The PostgreSQL acceptance tests run against a separate, disposable test database and cover TC-01–TC-07 and TC-13–TC-21 against real concurrent PostgreSQL connections, including an authenticated WebSocket disconnect/reconnect snapshot check.

Run only backend tests (the PostgreSQL acceptance test is skipped unless `TEST_DATABASE_URL` is set):

```sh
npm --prefix backend test
```

Or run the PostgreSQL acceptance test directly with an isolated test database:

```sh
cd backend
TEST_DATABASE_URL=postgresql://user:password@localhost:5432/ticketing_test npm test
```

Run frontend checks separately:

```sh
npm --prefix frontend ci
npm --prefix frontend run typecheck
npm --prefix frontend run build
```

Compute the Appendix B answers and HMAC with the implemented engine:

```sh
npm --prefix backend run compute-answers
```

Generate the report dataset after Compose is up (then measure both report endpoints against the 300 ms target; see [PERFORMANCE.md](./PERFORMANCE.md)):

```sh
sudo docker compose exec api node dist/src/cli.js seed-large-event --bookings 200000
```

## Architecture

```mermaid
flowchart LR
  Browser[Next.js / TypeScript] -->|same-origin REST| API[Node.js / Express]
  Browser <-->|authenticated WebSocket| API
  API --> DB[(PostgreSQL)]
  API --> Redis[(Redis sessions and broadcast)]
  API -->|transactional outbox| DB
  Worker[Node background worker] --> DB
  Worker --> Redis
  Worker -->|tickets, refunds, delayed payments, expiry| DB
```

### Data model and integrity

The `backend_` PostgreSQL tables are created by `backend/migrations/001_initial.sql`. `backend_events` belongs to an organizer and tracks a seat revision. Event-specific `backend_sections`, `backend_seat_rows`, and `backend_seats` hold prices, labels, and capacities; `backend_event_rules` and `backend_promotions` hold booking limits, timing, fee/tax, and promotion configuration. The frontend and pricing logic read venue names, seats, and prices from the database.

`backend_bookings` stores immutable poisha totals and a unique `(customer_id, idempotency_key)`; a PostgreSQL trigger enforces the allowed booking-state transition graph. `backend_booking_seats` stores allocated net prices. `backend_seat_allocations` has a unique `(event_id, seat_id)` constraint and a trigger checking event consistency; deterministic row locks serialize adjacent-seat validation and hold/payment/cancel changes. Expired holds are checked against the injected server clock in the transaction, so the worker is not needed to make a seat available.

`backend_payment_webhook_events` retains webhook deliveries. Successful payment and an outbox record commit together. The worker claims jobs with PostgreSQL locking; unique ticket-per-booking-seat and idempotent refund updates make retries safe. Reporting indexes include `(event_id, created_at DESC, id DESC)`, `(event_id, state, created_at)`, `(customer_id, created_at DESC, id DESC)`, seat lookup indexes, and normalized email-prefix search.

### Authentication and trade-offs

The API uses server-side Redis sessions with an `HttpOnly`, same-site cookie; the browser does not store a JWT. Mutating browser requests carry a session-bound CSRF token. REST and WebSocket requests check customer/organizer roles and ownership. Session, database, webhook, and seeded credentials are configured from environment variables; `.env.example` lists variable names only.

Seat holds are serialized by locking all relevant seat rows in stable order, with a unique database constraint as a final double-sale guard. The D2 policy permits a one-seat booking when exactly two adjacent free seats remain, avoiding stranded inventory. Server time is accessed through `backend/src/clock.ts`; tests can override it with `setClockForTests`, and seat expiry queries use that same timestamp. The worker polls durable outbox, refund, delayed-gateway, and expiry work separately from API request handling.

## Unfinished / not yet verified

* The PostgreSQL parallel-connection acceptance tests and a clean `docker compose up --build` smoke test have not been run in this coding environment; run `npm test` on a Docker host before submission.
* The report endpoints and indexes are implemented, but actual endpoint latency under 300 ms and measured before/after `EXPLAIN ANALYZE` plans on 200,000 bookings are pending; see [PERFORMANCE.md](./PERFORMANCE.md).
* The screenshots are controlled seat-map examples, not freshly captured from this Compose build.
* There is no real payment provider, email delivery, waiting list, production deployment, or live demo. Actual development time: 18 hours.
