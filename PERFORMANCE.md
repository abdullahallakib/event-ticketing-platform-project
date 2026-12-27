# Report performance

## Dataset and query shape

After Compose is running, generate the 200,000-booking event with:

```sh
docker compose exec api node dist/src/cli.js seed-large-event --bookings 200000
```

The organizer report (`GET /api/events/:id/reports/`) uses a fixed number of SQL queries regardless of the number of matching bookings: one daily revenue aggregate, one section capacity query, one section sales aggregate, one paid-refund aggregate, one bounded booking-page query, and one event-ownership check. It fills in empty business days in application code. Booking rows are joined to their user in the page query rather than fetched one by one.

The date range is limited to 367 days, page size to 100, and customer search is an indexed email-prefix match. The report uses a cursor based on `(created_at, id)`, so page size affects returned data but deep pages do not require scanning and discarding every preceding result.

## Slow booking-list query and optimization

The baseline illustrates why a deep offset and a casted date predicate can make PostgreSQL read and discard many rows:

```sql
SELECT b.id, u.email, b.state, b.created_at, b.payable_bdt
FROM backend_bookings AS b
JOIN backend_users AS u ON u.id = b.customer_id
WHERE b.event_id = 1
  AND b.created_at::date BETWEEN DATE '2026-12-01' AND DATE '2027-01-31'
ORDER BY b.created_at DESC, b.id DESC
LIMIT 50 OFFSET 199950;
```

The shipped query uses a half-open timestamp range, matching the event/date index, and a keyset cursor:

```sql
SELECT b.id, u.email, b.state, b.created_at, b.payable_bdt
FROM backend_bookings AS b
JOIN backend_users AS u ON u.id = b.customer_id
WHERE b.event_id = 1
  AND b.created_at >= TIMESTAMPTZ '2026-12-01 00:00:00+06'
  AND b.created_at < TIMESTAMPTZ '2027-02-01 00:00:00+06'
  AND (b.created_at, b.id) < (TIMESTAMPTZ '2026-01-15 12:00:00+06', 150000)
ORDER BY b.created_at DESC, b.id DESC
LIMIT 51;
```

Use dates and a cursor from the generated dataset when running the query; the example values demonstrate the query shape. The actual index is `backend_booking_event_created_idx (event_id, created_at DESC, id DESC)`. Keyset pagination seeks below the previous page's last row instead of skipping all older rows.

## `EXPLAIN ANALYZE` capture and outstanding measurement

The SQL and index changes are implemented, but no actual plans or response times have been captured here. The following commands deliberately drop the report index only inside a transaction, then roll back; run the baseline against a disposable performance database if preferred. Save the actual plan output here and record endpoint latency before submission:

```sql
BEGIN;
DROP INDEX backend_booking_event_created_idx;
EXPLAIN (ANALYZE, BUFFERS, VERBOSE)
SELECT b.id, u.email, b.state, b.created_at, b.payable_bdt
FROM backend_bookings AS b
JOIN backend_users AS u ON u.id = b.customer_id
WHERE b.event_id = 1
  AND b.created_at::date BETWEEN DATE '2026-12-01' AND DATE '2027-01-31'
ORDER BY b.created_at DESC, b.id DESC
LIMIT 50 OFFSET 199950;
ROLLBACK;

EXPLAIN (ANALYZE, BUFFERS, VERBOSE)
SELECT b.id, u.email, b.state, b.created_at, b.payable_bdt
FROM backend_bookings AS b
JOIN backend_users AS u ON u.id = b.customer_id
WHERE b.event_id = 1
  AND b.created_at >= TIMESTAMPTZ '2026-12-01 00:00:00+06'
  AND b.created_at < TIMESTAMPTZ '2027-02-01 00:00:00+06'
  AND (b.created_at, b.id) < (TIMESTAMPTZ '2026-01-15 12:00:00+06', 150000)
ORDER BY b.created_at DESC, b.id DESC
LIMIT 51;
```

**Unfinished acceptance evidence:** response times under 300 ms and measured before/after plans must still be verified on PostgreSQL with 200,000 bookings. No performance numbers are claimed without a run.
