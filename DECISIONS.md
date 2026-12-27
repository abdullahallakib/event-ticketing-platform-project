# Decisions and checkpoints

## C1 — What to lock

Lock the `SeatRow` records for every selected row in ascending primary-key order, not only the requested seat records. For the two competing E-row requests, both transactions then serialize on the same row before checking availability and the no-lonely-seat rule. Locking just E-1/E-2 and E-4/E-5 would allow both independent checks to pass while leaving E-3 alone.

## D1 — Preventing a double sale

The implementation uses a mix: deterministic PostgreSQL row locks serialize all seat decisions within each affected row, and a unique database constraint on `(event, seat)` prevents two live allocation rows for one seat even if a future code path forgets the lock. The row lock also protects the adjacent-seat invariant, which a per-seat uniqueness constraint cannot express. I rejected relying on `SERIALIZABLE` alone because it would require careful retry handling for serialization failures and still would not encode row-level business rules as clearly. An expired hold is deleted or ignored under the same row lock, so an idle worker is not part of the correctness path.

## D2 — The final adjacent pair

I allow a single-seat booking when exactly two free seats remain and they are adjacent in that row. Blocking it would strand both seats permanently, which is worse than the small one-time isolation it creates. The check has this narrow exception only; other selections still report every newly isolated free seat. TC-02 and TC-03 continue to reject their newly stranded seats.

## C2 — Money and rounding

Floating-point values cannot exactly represent many decimal fractions, so repeated percentage calculations can drift by a poisha and produce a different payable or refund. All calculations here use integer poisha and half-up integer arithmetic; only the final payable is rounded to whole BDT. For TC-11, 4,488.00 − 359.04 = 4,128.96 BDT; 2.5% is 103.224, which rounds to a 103.22 service fee. VAT is 5% × (4,128.96 + 103.22) = 211.609, which rounds to 211.61 BDT; the 4,443.79 total becomes 4,444 BDT.

## D3 — Success after hold expiry

If a verified success arrives after expiry and all original seats are still free, the webhook transaction re-locks their rows and reacquires them as sold before changing the booking to paid. If any seat is now sold or actively held by another booking, that customer's allocation is untouched and the paid amount becomes `refund_pending` for a full refund. The customer sees either confirmed tickets or an explicit pending-refund state; the browser never gets to claim a successful payment by itself.

## D4 — Booking states and transitions

The states are `awaiting_payment`, `expired`, `payment_failed`, `paid`, `amount_mismatch`, `refund_pending`, and `refunded`. A PostgreSQL trigger rejects transitions outside the explicit state graph, including any transition out of `refunded`; payment, expiry, and cancellation updates run transactionally alongside their allocation changes. Duplicate successes and late failures preserve the current paid state, and the allocation uniqueness constraint independently blocks an illegal double sale.

## D5 — Seat map design

The phone layout puts the event and section filters first, then a compact stage reference and seat rows, with the current selection and hold action directly below the map. A customer can filter down to one database-defined section, inspect each seat's section and price, and still navigate every seat by keyboard; state is conveyed by text/glyph as well as contrast-safe color. I tried a large color-coded floor-plan with a fixed bottom checkout drawer and dropped it because it hid seat labels at 360 px and made keyboard focus order unclear. [The desktop screenshot](./seat-map-desktop.png) and [the 360 px mobile screenshot](./seat-map-mobile.png) show the React UI with a controlled snapshot fixture; the live PostgreSQL data view still needs a container smoke test.

## D6 — Catching up after WebSocket loss

Each committed seat change increments a persistent event revision and is sent with that revision. The browser compares it to the last seen revision and asks for `resync` when it detects a gap; after any reconnect the server sends a complete current seat snapshot and server time. Thus it does not need to replay a finite message buffer or reload the page, and the full snapshot also repairs a connection that ended without a detectable final gap.

## C3 — Crash after payment commit

The payment state change and a unique ticket-creation outbox record commit in one PostgreSQL transaction. If the process crashes before replying, the gateway retries the same event; the next request records that delivery, observes the already-paid booking, and does not enqueue another ticket job. A separate Node worker polls the committed outbox, and creates each ticket with a unique booking-seat key before marking the outbox record processed. If the worker crashes mid-job, its transaction rolls back and a later poll safely retries.

## C4 — Deep booking pages

Offset pagination must count/skip every earlier row, so page 5,000 can be slow even when the ordering fields are indexed. The report uses a stable descending `(created_at, id)` keyset cursor and a matching composite index; the next page seeks directly below the last row returned.

## D7 — 20,000 simultaneous seat-map viewers

The first pressure point is likely the Node API's WebSocket connections and Redis Pub/Sub fan-out, followed by repeated snapshot reads from PostgreSQL; the database's row locks matter mainly at purchase time, not for map viewing. I would first add capacity limits, metrics, and load tests, then horizontally scale API instances and Redis with a deliberate broadcast topology. Next I would cache immutable seat/section metadata and serve revisioned availability snapshots from a read-optimized path, then add backpressure and per-event fan-out partitioning. Only after those measurements would I consider database partitioning or sharding, because splitting a single event's seat ownership across independent writers makes the core invariant harder.
