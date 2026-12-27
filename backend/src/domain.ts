import crypto from "node:crypto";
import { Pool, PoolClient } from "pg";
import { serverNow } from "./clock";
import { pool as defaultPool, transaction } from "./db";
import { publishSeatChange } from "./live";
import { PricePromotion, PriceSeat, money, priceBooking, refundForSeat } from "./pricing";

export class HoldError extends Error {
  constructor(public status: number, public body: Record<string, unknown>) {
    super(String(body.error ?? "Hold could not be created."));
  }
}

export class WebhookError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export type Account = { id: number; email: string; role: "customer" | "organizer" };
type SeatRow = { id: number; label: string; seat_count: number; sort_order: number };

export function parseSeatLabel(label: string): [string, number] {
  const match = /^(.+)-([1-9]\d*)$/.exec(label);
  if (!match) throw new HoldError(400, { error: `Invalid seat label: ${JSON.stringify(label)}.` });
  return [match[1], Number(match[2])];
}

function rowLonely(number: number, taken: Set<number>, count: number): boolean {
  return !taken.has(number) &&
    (number === 1 || taken.has(number - 1)) &&
    (number === count || taken.has(number + 1));
}

export function lonelyViolations(
  rows: SeatRow[],
  selected: Array<{ rowId: number; number: number }>,
  allocated: Array<{ rowId: number; number: number }>,
): Array<{ rule_id: string; seats: string[]; message: string }> {
  const selectedByRow = new Map<number, Set<number>>();
  const takenByRow = new Map<number, Set<number>>();
  for (const seat of selected) {
    const set = selectedByRow.get(seat.rowId) ?? new Set<number>();
    set.add(seat.number);
    selectedByRow.set(seat.rowId, set);
  }
  for (const seat of allocated) {
    const set = takenByRow.get(seat.rowId) ?? new Set<number>();
    set.add(seat.number);
    takenByRow.set(seat.rowId, set);
  }
  const violations: Array<{ rule_id: string; seats: string[]; message: string }> = [];
  for (const row of rows) {
    const before = takenByRow.get(row.id) ?? new Set<number>();
    const adding = selectedByRow.get(row.id) ?? new Set<number>();
    const after = new Set([...before, ...adding]);
    const free = Array.from({ length: row.seat_count }, (_, index) => index + 1).filter((n) => !before.has(n));
    if (free.length === 2 && free[1] === free[0] + 1 && adding.size === 1 && [...adding].every((n) => free.includes(n))) {
      continue;
    }
    for (let number = 1; number <= row.seat_count; number++) {
      if (rowLonely(number, after, row.seat_count) && !rowLonely(number, before, row.seat_count)) {
        violations.push({
          rule_id: "NO_LONELY_SEAT",
          seats: [`${row.label}-${number}`],
          message: `That selection would leave ${row.label}-${number} as a single free seat.`,
        });
      }
    }
  }
  return violations;
}

async function promotionsForEvent(client: PoolClient, eventId: number): Promise<PricePromotion[]> {
  const { rows } = await client.query(
    `SELECT p.*, COALESCE(array_agg(s.code) FILTER (WHERE s.code IS NOT NULL), '{}') AS section_codes
       FROM backend_promotions p
       LEFT JOIN backend_promotion_sections ps ON ps.promotion_id=p.id
       LEFT JOIN backend_sections s ON s.id=ps.section_id
      WHERE p.event_id=$1 GROUP BY p.id`,
    [eventId],
  );
  return rows.map((row) => ({
    kind: row.kind,
    rateBps: row.rate_bps,
    code: row.code,
    minimumPoisha: row.minimum_poisha,
    minimumSeats: row.minimum_seats,
    capPoisha: row.cap_poisha,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    eligibleSectionCodes: new Set<string>(row.section_codes),
  }));
}

export async function createHold(
  userId: number,
  eventId: number,
  labels: string[],
  idempotencyKey: string,
  coupon: string | null,
  db: Pool = defaultPool,
): Promise<{ id: number; replay: boolean }> {
  if (!Array.isArray(labels) || !labels.length || labels.some((label) => typeof label !== "string") || new Set(labels).size !== labels.length) {
    throw new HoldError(400, { error: "Select one or more distinct seats." });
  }
  const requested = new Map(labels.map((label) => [label, parseSeatLabel(label)]));
  const fingerprint = crypto.createHash("sha256").update(JSON.stringify({
    event_id: eventId,
    seats: [...labels].sort(),
    coupon: (coupon ?? "").toUpperCase(),
  })).digest("hex");
  let committedChange: { revision: number; changes: Array<{ seat: string; state: string }> } | null = null;
  const bookingId = await transactionFor(db, async (client) => {
    await client.query("SELECT id FROM backend_users WHERE id=$1 FOR UPDATE", [userId]);
    const existing = await client.query(
      "SELECT id, request_fingerprint FROM backend_bookings WHERE customer_id=$1 AND idempotency_key=$2",
      [userId, idempotencyKey],
    );
    if (existing.rowCount) {
      if (existing.rows[0].request_fingerprint !== fingerprint) {
        throw new HoldError(409, { error: "This Idempotency-Key was already used for a different request." });
      }
      return { id: Number(existing.rows[0].id), replay: true };
    }
    const eventResult = await client.query(
      `SELECT e.id, r.max_booking_seats, r.hold_minutes, r.fee_rate_bps,
              r.fee_min_poisha, r.fee_max_poisha, r.vat_rate_bps
         FROM backend_events e JOIN backend_event_rules r ON r.event_id=e.id WHERE e.id=$1`,
      [eventId],
    );
    if (!eventResult.rowCount) throw new HoldError(404, { error: "Event not found." });
    const rules = eventResult.rows[0];
    const rowLabels = [...new Set([...requested.values()].map(([row]) => row))];
    const lockedRows = await client.query<SeatRow>(
      `SELECT id, label, seat_count, sort_order FROM backend_seat_rows
        WHERE event_id=$1 AND label=ANY($2::text[]) ORDER BY id FOR UPDATE`,
      [eventId, rowLabels],
    );
    if (lockedRows.rowCount !== rowLabels.length) {
      throw new HoldError(400, { error: "One or more seats do not belong to this event." });
    }
    const rowsByLabel = new Map(lockedRows.rows.map((row) => [row.label, row]));
    const seatsResult = await client.query(
      `SELECT s.id, s.number, r.id AS row_id, r.label AS row_label, r.sort_order,
              sec.code AS section_code, sec.name AS section_name, sec.price_poisha
         FROM backend_seats s
         JOIN backend_seat_rows r ON r.id=s.row_id
         JOIN backend_sections sec ON sec.id=r.section_id
        WHERE r.event_id=$1 AND r.id=ANY($2::bigint[])
        ORDER BY r.sort_order, s.number`,
      [eventId, lockedRows.rows.map((row) => row.id)],
    );
    const seatsByLabel = new Map(seatsResult.rows.map((seat) => [`${seat.row_label}-${seat.number}`, seat]));
    if ([...requested.keys()].some((label) => !seatsByLabel.has(label))) {
      throw new HoldError(400, { error: "One or more seats do not belong to this event." });
    }
    const selected = labels.map((label) => seatsByLabel.get(label)!);
    if (selected.length > rules.max_booking_seats) {
      throw new HoldError(400, {
        error: `A booking can contain at most ${rules.max_booking_seats} seats.`,
        rule_id: "MAX_SEATS",
      });
    }
    const rowIds = lockedRows.rows.map((row) => row.id);
    const now = serverNow();
    const stale = await client.query(
      `DELETE FROM backend_seat_allocations
        WHERE event_id=$1 AND status='held' AND expires_at <= $2
          AND seat_id IN (SELECT id FROM backend_seats WHERE row_id=ANY($3::bigint[]))
        RETURNING seat_id`,
      [eventId, now, rowIds],
    );
    const staleLabels = stale.rowCount
      ? (await client.query(
          `SELECT r.label || '-' || s.number AS label FROM backend_seats s
            JOIN backend_seat_rows r ON r.id=s.row_id WHERE s.id=ANY($1::bigint[])`,
          [stale.rows.map((row) => row.seat_id)],
        )).rows.map((row) => row.label as string)
      : [];
    const selectedIds = selected.map((seat) => seat.id);
    const conflicts = await client.query(
      `SELECT r.label || '-' || s.number AS label FROM backend_seat_allocations a
         JOIN backend_seats s ON s.id=a.seat_id JOIN backend_seat_rows r ON r.id=s.row_id
        WHERE a.event_id=$1 AND a.seat_id=ANY($2::bigint[])
          AND (a.status='sold' OR a.expires_at>$3)`,
      [eventId, selectedIds, now],
    );
    if (conflicts.rowCount) {
      throw new HoldError(409, {
        error: "Some selected seats are no longer available.",
        taken: conflicts.rows.map((row) => row.label).sort(),
      });
    }
    const allocations = await client.query(
      `SELECT s.row_id, s.number FROM backend_seat_allocations a
         JOIN backend_seats s ON s.id=a.seat_id
        WHERE a.event_id=$1 AND s.row_id=ANY($2::bigint[])
          AND (a.status='sold' OR a.expires_at>$3)`,
      [eventId, rowIds, now],
    );
    const violations = lonelyViolations(
      lockedRows.rows,
      selected.map((seat) => ({ rowId: Number(seat.row_id), number: seat.number })),
      allocations.rows.map((seat) => ({ rowId: Number(seat.row_id), number: seat.number })),
    );
    if (violations.length) {
      throw new HoldError(409, { error: "Selection would leave isolated seats.", violations });
    }
    const priceSeats: PriceSeat[] = selected.map((seat) => ({
      label: `${seat.row_label}-${seat.number}`,
      rowOrder: seat.sort_order,
      number: seat.number,
      sectionCode: seat.section_code,
      pricePoisha: seat.price_poisha,
    }));
    const priced = priceBooking(
      priceSeats,
      await promotionsForEvent(client, eventId),
      coupon,
      now,
      {
        feeRateBps: rules.fee_rate_bps,
        feeMinPoisha: rules.fee_min_poisha,
        feeMaxPoisha: rules.fee_max_poisha,
        vatRateBps: rules.vat_rate_bps,
      },
    );
    const expiresAt = new Date(now.getTime() + rules.hold_minutes * 60_000);
    const paymentRef = `PAY-${crypto.randomUUID().replaceAll("-", "")}`;
    const created = await client.query(
      `INSERT INTO backend_bookings
        (event_id, customer_id, created_at, expires_at, idempotency_key, request_fingerprint, payment_ref,
         gross_poisha, early_bird_poisha, discount_poisha, service_fee_poisha, vat_poisha, payable_bdt)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
      [
        eventId, userId, now, expiresAt, idempotencyKey, fingerprint, paymentRef,
        priced.grossPoisha, priced.earlyBirdPoisha, priced.discountPoisha,
        priced.serviceFeePoisha, priced.vatPoisha, priced.payableBdt,
      ],
    );
    const id = Number(created.rows[0].id);
    const priceByLabel = new Map(priced.netPrices);
    for (const seat of selected) {
      const label = `${seat.row_label}-${seat.number}`;
      await client.query(
        `INSERT INTO backend_booking_seats(booking_id, seat_id, net_poisha) VALUES ($1,$2,$3)`,
        [id, seat.id, priceByLabel.get(label)],
      );
      await client.query(
        `INSERT INTO backend_seat_allocations(event_id, seat_id, booking_id, status, expires_at)
         VALUES ($1,$2,$3,'held',$4)`,
        [eventId, seat.id, id, expiresAt],
      );
    }
    const revisionResult = await client.query(
      "UPDATE backend_events SET seat_revision=seat_revision+1 WHERE id=$1 RETURNING seat_revision",
      [eventId],
    );
    committedChange = {
      revision: Number(revisionResult.rows[0].seat_revision),
      changes: [
        ...staleLabels.filter((label) => !selected.some((seat) => `${seat.row_label}-${seat.number}` === label))
          .map((seat) => ({ seat, state: "available" })),
        ...selected.map((seat) => ({ seat: `${seat.row_label}-${seat.number}`, state: "held" })),
      ],
    };
    return { id, replay: false };
  });
  if (committedChange) await publishSeatChange(eventId, committedChange);
  return bookingId;
}

async function transactionFor<T>(db: Pool, work: (client: PoolClient) => Promise<T>,): Promise<T> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    if (isUniqueViolation(error)) {
      throw new HoldError(409, { error: "Some selected seats are no longer available.", taken: [] });
    }
    throw error;
  } finally {
    client.release();
  }
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "23505");
}

export async function seatSnapshot(eventId: number) {
  const { rows: eventRows } = await defaultPool.query(
    `SELECT e.seat_revision, r.max_booking_seats, r.hold_minutes
       FROM backend_events e JOIN backend_event_rules r ON r.event_id=e.id WHERE e.id=$1`,
    [eventId],
  );
  if (!eventRows.length) return null;
  const { rows } = await defaultPool.query(
    `SELECT s.number, r.label AS row_label, sec.name AS section_name, sec.price_poisha,
            a.status AS allocation_status, a.expires_at
       FROM backend_seats s JOIN backend_seat_rows r ON r.id=s.row_id
       JOIN backend_sections sec ON sec.id=r.section_id
       LEFT JOIN backend_seat_allocations a ON a.event_id=r.event_id AND a.seat_id=s.id
      WHERE r.event_id=$1 ORDER BY r.sort_order, s.number`,
    [eventId],
  );
  const now = serverNow();
  return {
    type: "snapshot",
    server_time: now.toISOString(),
    revision: Number(eventRows[0].seat_revision),
    max_booking_seats: eventRows[0].max_booking_seats,
    hold_minutes: eventRows[0].hold_minutes,
    seats: rows.map((seat) => ({
      label: `${seat.row_label}-${seat.number}`,
      row: seat.row_label,
      number: seat.number,
      section: seat.section_name,
      price_poisha: seat.price_poisha,
      state: seat.allocation_status === "sold" ? "sold" : seat.expires_at && new Date(seat.expires_at) > now ? "held" : "available",
    })),
  };
}

export async function bookingPayload(bookingId: number, customerId?: number) {
  const filters = customerId === undefined ? "b.id=$1" : "b.id=$1 AND b.customer_id=$2";
  const values = customerId === undefined ? [bookingId] : [bookingId, customerId];
  const result = await defaultPool.query(
    `SELECT b.*, e.name AS event_name FROM backend_bookings b
       JOIN backend_events e ON e.id=b.event_id WHERE ${filters}`,
    values,
  );
  if (!result.rowCount) return null;
  const booking = result.rows[0];
  const { rows: items } = await defaultPool.query(
    `SELECT r.label || '-' || s.number AS label, sec.name AS section_name,
            bs.net_poisha, bs.cancelled_at, bs.refund_poisha, t.ticket_code, t.revoked_at
       FROM backend_booking_seats bs JOIN backend_seats s ON s.id=bs.seat_id
       JOIN backend_seat_rows r ON r.id=s.row_id JOIN backend_sections sec ON sec.id=r.section_id
       LEFT JOIN backend_tickets t ON t.booking_seat_id=bs.id
      WHERE bs.booking_id=$1 ORDER BY r.sort_order,s.number`,
    [bookingId],
  );
  const now = serverNow();
  const state = booking.state === "awaiting_payment" && new Date(booking.expires_at) <= now ? "expired" : booking.state;
  return {
    id: Number(booking.id),
    event_id: Number(booking.event_id),
    event_name: booking.event_name,
    state,
    status_reason: booking.status_reason,
    created_at: new Date(booking.created_at).toISOString(),
    expires_at: new Date(booking.expires_at).toISOString(),
    payment_ref: booking.payment_ref,
    breakdown: {
      gross: money(booking.gross_poisha),
      early_bird: money(booking.early_bird_poisha),
      discount: money(booking.discount_poisha),
      service_fee: money(booking.service_fee_poisha),
      vat: money(booking.vat_poisha),
      payable_bdt: booking.payable_bdt,
    },
    refunded: money(booking.refunded_poisha),
    seats: items.map((item) => ({
      label: item.label,
      section: item.section_name,
      net_price: money(item.net_poisha),
      cancelled: item.cancelled_at !== null,
      refund: money(item.refund_poisha),
      ticket_code: item.cancelled_at === null && item.revoked_at === null ? item.ticket_code : null,
    })),
  };
}

export async function cancelBookingSeats(bookingId: number, customerId: number, labels: unknown) {
  if (!Array.isArray(labels) || !labels.length || labels.some((label) => typeof label !== "string")) {
    throw new HoldError(400, { error: "Choose one or more seat labels to cancel." });
  }
  if (new Set(labels).size !== labels.length) throw new HoldError(400, { error: "Choose distinct seats to cancel." });
  const now = serverNow();
  let refundPoisha = 0;
  let eventId = 0;
  let change: { revision: number; changes: Array<{ seat: string; state: string }> } | null = null;
  await transaction(async (client) => {
    const bookingResult = await client.query(
      `SELECT b.*, e.starts_at FROM backend_bookings b JOIN backend_events e ON e.id=b.event_id
        WHERE b.id=$1 AND b.customer_id=$2 FOR UPDATE`,
      [bookingId, customerId],
    );
    if (!bookingResult.rowCount) throw new HoldError(404, { error: "Booking not found." });
    const booking = bookingResult.rows[0];
    if (booking.state !== "paid") throw new HoldError(409, { error: "Only paid bookings can be cancelled." });
    eventId = Number(booking.event_id);
    const items = await client.query(
      `SELECT bs.id, bs.seat_id, bs.net_poisha, bs.cancelled_at, r.id AS row_id, r.label || '-' || s.number AS label
         FROM backend_booking_seats bs JOIN backend_seats s ON s.id=bs.seat_id
         JOIN backend_seat_rows r ON r.id=s.row_id WHERE bs.booking_id=$1
        ORDER BY r.id,s.number FOR UPDATE OF bs`,
      [bookingId],
    );
    const byLabel = new Map(items.rows.map((item) => [item.label, item]));
    if (labels.some((label) => !byLabel.has(label))) throw new HoldError(404, { error: "One or more seats were not found in this booking." });
    const selected = labels.map((label) => byLabel.get(label)!);
    if (selected.some((item) => item.cancelled_at !== null)) throw new HoldError(409, { error: "One or more seats were already cancelled." });
    const rowIds = [...new Set(selected.map((item) => Number(item.row_id)))].sort((a, b) => a - b);
    await client.query("SELECT id FROM backend_seat_rows WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE", [rowIds]);
    for (const item of selected) {
      const amount = refundForSeat(item.net_poisha, new Date(booking.starts_at), now);
      refundPoisha += amount;
      await client.query(
        "UPDATE backend_booking_seats SET cancelled_at=$1, refund_poisha=$2 WHERE id=$3",
        [now, amount, item.id],
      );
      await client.query("DELETE FROM backend_seat_allocations WHERE booking_id=$1 AND seat_id=$2", [bookingId, item.seat_id]);
      await client.query(
        "UPDATE backend_tickets SET revoked_at=$1 WHERE booking_seat_id=$2 AND revoked_at IS NULL",
        [now, item.id],
      );
    }
    await client.query(
      "INSERT INTO backend_refunds(booking_id,created_at,amount_poisha,status) VALUES($1,$2,$3,'paid')",
      [bookingId, now, refundPoisha],
    );
    const active = await client.query(
      "SELECT count(*)::int AS count FROM backend_booking_seats WHERE booking_id=$1 AND cancelled_at IS NULL",
      [bookingId],
    );
    await client.query(
      "UPDATE backend_bookings SET refunded_poisha=refunded_poisha+$1, state=CASE WHEN $2=0 THEN 'refunded' ELSE state END WHERE id=$3",
      [refundPoisha, active.rows[0].count, bookingId],
    );
    const revision = await client.query(
      "UPDATE backend_events SET seat_revision=seat_revision+1 WHERE id=$1 RETURNING seat_revision",
      [eventId],
    );
    change = {
      revision: Number(revision.rows[0].seat_revision),
      changes: selected.map((item) => ({ seat: item.label, state: "available" })),
    };
  });
  if (change) await publishSeatChange(eventId, change);
  return refundPoisha;
}

export function signatureFor(timestamp: string, rawBody: Buffer): string {
  return crypto.createHmac("sha256", process.env.PAYMENT_WEBHOOK_SECRET ?? "whsec_fullstack_test")
    .update(timestamp).update(".").update(rawBody).digest("hex");
}

export async function receiveWebhook(rawBody: Buffer, timestampHeader?: string, signature?: string) {
  const now = serverNow();
  let payload: any;
  try {
    payload = JSON.parse(rawBody.toString("utf8"));
  } catch {
    await recordRejected(rawBody, `invalid-${crypto.randomUUID()}`, "invalid", "", 0, "invalid_body");
    throw new WebhookError(400, "Invalid webhook body.");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    await recordRejected(rawBody, `invalid-${crypto.randomUUID()}`, "invalid", "", 0, "invalid_body");
    throw new WebhookError(400, "Invalid webhook body.");
  }
  const eventId = typeof payload.event_id === "string" ? payload.event_id : "";
  const eventType = typeof payload.type === "string" ? payload.type : "";
  const paymentRef = typeof payload.payment_ref === "string" ? payload.payment_ref : "";
  if (!eventId || !eventType || !paymentRef) {
    await recordRejected(rawBody, eventId || `invalid-${crypto.randomUUID()}`, eventType || "invalid", paymentRef, 0, "invalid_body");
    throw new WebhookError(400, "Invalid webhook body.");
  }
  if (eventId.length > 120 || eventType.length > 40 || paymentRef.length > 80) {
    await recordRejected(rawBody, eventId, eventType, paymentRef, 0, "invalid_body");
    throw new WebhookError(400, "Invalid webhook body.");
  }
  const timestamp = timestampHeader && /^\d+$/.test(timestampHeader) ? Number(timestampHeader) : NaN;
  if (!Number.isSafeInteger(timestamp)) {
    await recordRejected(rawBody, eventId, eventType, paymentRef, 0, "invalid_timestamp");
    throw new WebhookError(401, "Invalid webhook timestamp.");
  }
  const expected = signatureFor(String(timestamp), rawBody);
  if (!signature || !/^[0-9a-f]{64}$/i.test(signature) || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature.toLowerCase()))) {
    await recordRejected(rawBody, eventId, eventType, paymentRef, timestamp, "invalid_signature");
    throw new WebhookError(401, "Invalid webhook signature.");
  }
  if (Math.abs(Math.floor(now.getTime() / 1000) - timestamp) > 300) {
    await transaction(async (client) => {
      await client.query(
        `INSERT INTO backend_payment_webhook_events(event_id,event_type,payment_ref,raw_body,received_at,timestamp_header,signature_valid,outcome)
         VALUES($1,$2,$3,$4,$5,$6,true,'stale_timestamp')
         ON CONFLICT(event_id) WHERE signature_valid AND outcome <> 'stale_timestamp' DO NOTHING`,
        [eventId, eventType, paymentRef, rawBody, now, timestamp],
      );
    });
    throw new WebhookError(401, "Webhook timestamp is outside the five-minute window.");
  }
  if (!["payment.succeeded", "payment.failed"].includes(eventType)) {
    await recordRejected(rawBody, eventId, eventType, paymentRef, timestamp, "unsupported_event");
    throw new WebhookError(400, "Unsupported payment event.");
  }
  if (!Number.isInteger(payload.amount) || payload.amount < 0) {
    await recordRejected(rawBody, eventId, eventType, paymentRef, timestamp, "invalid_amount");
    throw new WebhookError(400, "Amount must be a non-negative whole BDT integer.");
  }
  let eventIdForBroadcast: number | null = null;
  let change: { revision: number; changes: Array<{ seat: string; state: string }> } | null = null;
  const result = await transaction(async (client) => {
    const inserted = await client.query(
      `INSERT INTO backend_payment_webhook_events
        (event_id,event_type,payment_ref,raw_body,received_at,timestamp_header,signature_valid)
       VALUES($1,$2,$3,$4,$5,$6,true)
       ON CONFLICT(event_id) WHERE signature_valid AND outcome <> 'stale_timestamp' DO NOTHING RETURNING id`,
      [eventId, eventType, paymentRef, rawBody, now, timestamp],
    );
    if (!inserted.rowCount) {
      const duplicate = await client.query(
        `SELECT outcome, raw_body, b.state FROM backend_payment_webhook_events w
           LEFT JOIN backend_bookings b ON b.payment_ref=w.payment_ref
          WHERE w.event_id=$1 AND w.signature_valid=true AND w.outcome <> 'stale_timestamp'`,
        [eventId],
      );
      if (duplicate.rows[0] && !Buffer.from(duplicate.rows[0].raw_body).equals(rawBody)) {
        throw new WebhookError(409, "Webhook event_id was already used with a different body.");
      }
      return { accepted: true, state: duplicate.rows[0]?.state ?? "unknown_payment", duplicate: true };
    }
    const bookingResult = await client.query(
      "SELECT * FROM backend_bookings WHERE payment_ref=$1 FOR UPDATE",
      [paymentRef],
    );
    if (!bookingResult.rowCount) {
      await client.query("UPDATE backend_payment_webhook_events SET outcome='unknown_payment' WHERE id=$1", [inserted.rows[0].id]);
      return { accepted: false, state: "unknown_payment" };
    }
    const booking = bookingResult.rows[0];
    const recordOutcome = async (outcome: string) => {
      await client.query("UPDATE backend_payment_webhook_events SET outcome=$1 WHERE id=$2", [outcome, inserted.rows[0].id]);
    };
    if (payload.amount !== booking.payable_bdt) {
      if (!["paid", "refund_pending", "refunded"].includes(booking.state)) {
        await client.query(
          `UPDATE backend_bookings SET state='amount_mismatch', status_reason=$1 WHERE id=$2`,
          [`Webhook amount ${payload.amount} did not match expected ${booking.payable_bdt} BDT.`, booking.id],
        );
      }
      await recordOutcome("amount_mismatch");
      return { accepted: true, state: booking.state === "awaiting_payment" || booking.state === "expired" || booking.state === "payment_failed" ? "amount_mismatch" : booking.state, reason: "amount_mismatch" };
    }
    if (eventType === "payment.succeeded") {
      if (["paid", "refund_pending", "refunded"].includes(booking.state)) {
        await recordOutcome("duplicate_success");
        return { accepted: true, state: booking.state };
      }
      const bookingSeats = await client.query(
        `SELECT bs.seat_id, r.id AS row_id, r.label || '-' || s.number AS label, s.number, r.label AS row_label,
                r.seat_count, r.sort_order
           FROM backend_booking_seats bs JOIN backend_seats s ON s.id=bs.seat_id
           JOIN backend_seat_rows r ON r.id=s.row_id WHERE bs.booking_id=$1
          ORDER BY r.id,s.number`,
        [booking.id],
      );
      const rowIds = [...new Set(bookingSeats.rows.map((seat) => Number(seat.row_id)))].sort((a, b) => a - b);
      const lockedRows = await client.query(
        "SELECT id,label,seat_count,sort_order FROM backend_seat_rows WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE",
        [rowIds],
      );
      const expiredAllocations = await client.query(
        `DELETE FROM backend_seat_allocations WHERE event_id=$1 AND status='held' AND expires_at<=$3
          AND seat_id IN (SELECT id FROM backend_seats WHERE row_id=ANY($2::bigint[]))
          RETURNING seat_id`,
        [booking.event_id, rowIds, now],
      );
      const expiredLabels = expiredAllocations.rowCount
        ? (await client.query(
            `SELECT r.label || '-' || s.number AS label FROM backend_seats s
              JOIN backend_seat_rows r ON r.id=s.row_id WHERE s.id=ANY($1::bigint[])`,
            [expiredAllocations.rows.map((row) => row.seat_id)],
          )).rows.map((row) => row.label as string)
        : [];
      const seatIds = bookingSeats.rows.map((seat) => seat.seat_id);
      const conflicts = await client.query(
        `SELECT r.label || '-' || s.number AS label FROM backend_seat_allocations a
          JOIN backend_seats s ON s.id=a.seat_id JOIN backend_seat_rows r ON r.id=s.row_id
         WHERE a.event_id=$1 AND a.seat_id=ANY($2::bigint[]) AND a.booking_id<>$3
           AND (a.status='sold' OR a.expires_at>$4)`,
        [booking.event_id, seatIds, booking.id, now],
      );
      let violations: Array<{ rule_id: string; seats: string[]; message: string }> = [];
      if (!conflicts.rowCount) {
        const active = await client.query(
          `SELECT s.row_id,s.number FROM backend_seat_allocations a JOIN backend_seats s ON s.id=a.seat_id
            WHERE a.event_id=$1 AND s.row_id=ANY($2::bigint[]) AND (a.status='sold' OR a.expires_at>$3)`,
          [booking.event_id, rowIds, now],
        );
        violations = lonelyViolations(
          lockedRows.rows,
          bookingSeats.rows.map((seat) => ({ rowId: Number(seat.row_id), number: seat.number })),
          active.rows.map((seat) => ({ rowId: Number(seat.row_id), number: seat.number })),
        );
      }
      if (conflicts.rowCount || violations.length) {
        const reason = conflicts.rowCount
          ? `Seat ${conflicts.rows[0].label} is no longer available.`
          : "Late payment could not reacquire seats without leaving a single free seat.";
        await client.query(
          "UPDATE backend_bookings SET state='refund_pending',status_reason=$1 WHERE id=$2",
          [reason, booking.id],
        );
        await client.query(
          `INSERT INTO backend_refunds(booking_id,created_at,amount_poisha,provider_ref,status)
           VALUES($1,$2,$3,$4,'pending') ON CONFLICT DO NOTHING`,
          [booking.id, now, booking.payable_bdt * 100, `REF-${booking.payment_ref}`],
        );
        await client.query(
          `INSERT INTO backend_outbox_events(topic,aggregate_id,created_at)
           VALUES('issue_refund',$1,$2) ON CONFLICT(topic,aggregate_id) DO NOTHING`,
          [booking.id, now],
        );
        if (expiredLabels.length) {
          const revision = await client.query(
            "UPDATE backend_events SET seat_revision=seat_revision+1 WHERE id=$1 RETURNING seat_revision",
            [booking.event_id],
          );
          eventIdForBroadcast = Number(booking.event_id);
          change = {
            revision: Number(revision.rows[0].seat_revision),
            changes: expiredLabels.map((seat) => ({ seat, state: "available" })),
          };
        }
        await recordOutcome(conflicts.rowCount ? "refund_pending_seats_unavailable" : "refund_pending_seat_rule");
        return {
          accepted: true,
          state: "refund_pending",
          reason: conflicts.rowCount ? "seats_unavailable" : "no_lone_seat",
          violations,
        };
      }
      for (const seat of bookingSeats.rows) {
        await client.query(
          `INSERT INTO backend_seat_allocations(event_id,seat_id,booking_id,status,expires_at)
           VALUES($1,$2,$3,'sold',$4)
           ON CONFLICT(event_id,seat_id) DO UPDATE SET status='sold',booking_id=EXCLUDED.booking_id,expires_at=EXCLUDED.expires_at`,
          [booking.event_id, seat.seat_id, booking.id, booking.expires_at],
        );
      }
      await client.query("UPDATE backend_bookings SET state='paid',status_reason='' WHERE id=$1", [booking.id]);
      await client.query(
        `INSERT INTO backend_outbox_events(topic,aggregate_id,created_at)
         VALUES('create_tickets',$1,$2) ON CONFLICT(topic,aggregate_id) DO NOTHING`,
        [booking.id, now],
      );
      const revision = await client.query(
        "UPDATE backend_events SET seat_revision=seat_revision+1 WHERE id=$1 RETURNING seat_revision",
        [booking.event_id],
      );
      eventIdForBroadcast = Number(booking.event_id);
      const soldLabels = new Set(bookingSeats.rows.map((seat) => seat.label));
      change = {
        revision: Number(revision.rows[0].seat_revision),
        changes: [
          ...expiredLabels.filter((seat) => !soldLabels.has(seat)).map((seat) => ({ seat, state: "available" })),
          ...bookingSeats.rows.map((seat) => ({ seat: seat.label, state: "sold" })),
        ],
      };
      await recordOutcome("paid");
      return { accepted: true, state: "paid" };
    }
    if (!["paid", "refund_pending", "refunded"].includes(booking.state)) {
      await client.query(
        "UPDATE backend_bookings SET state='payment_failed',status_reason='Payment was reported as failed by the gateway.' WHERE id=$1",
        [booking.id],
      );
      const allocations = await client.query(
        `DELETE FROM backend_seat_allocations WHERE booking_id=$1 AND status='held'
         RETURNING seat_id`,
        [booking.id],
      );
      if (allocations.rowCount) {
        const labels = await client.query(
          `SELECT r.label || '-' || s.number AS label FROM backend_seats s
            JOIN backend_seat_rows r ON r.id=s.row_id WHERE s.id=ANY($1::bigint[])`,
          [allocations.rows.map((row) => row.seat_id)],
        );
        const revision = await client.query(
          "UPDATE backend_events SET seat_revision=seat_revision+1 WHERE id=$1 RETURNING seat_revision",
          [booking.event_id],
        );
        eventIdForBroadcast = Number(booking.event_id);
        change = {
          revision: Number(revision.rows[0].seat_revision),
          changes: labels.rows.map((row) => ({ seat: row.label, state: "available" })),
        };
      }
    }
    await recordOutcome(booking.state === "paid" ? "ignored_after_success" : "failed");
    return { accepted: true, state: booking.state === "paid" ? "paid" : "payment_failed" };
  });
  if (eventIdForBroadcast && change) await publishSeatChange(eventIdForBroadcast, change);
  return result;
}

async function recordRejected(rawBody: Buffer, eventId: string, eventType: string, paymentRef: string, timestamp: number, outcome: string) {
  const receivedAt = serverNow();
  await defaultPool.query(
    `INSERT INTO backend_payment_webhook_events
      (event_id,event_type,payment_ref,raw_body,received_at,timestamp_header,signature_valid,outcome)
     VALUES($1,$2,$3,$4,$5,$6,false,$7)`,
    [eventId.slice(0, 120), eventType.slice(0, 40), paymentRef.slice(0, 80), rawBody, receivedAt, timestamp, outcome],
  );
}

export async function processOutbox(batchSize = 100): Promise<{ tickets: number; refunds: number }> {
  let tickets = 0;
  let refunds = 0;
  while (true) {
    const processed = await transaction(async (client) => {
      const now = serverNow();
      const outbox = await client.query(
        `SELECT * FROM backend_outbox_events WHERE processed_at IS NULL
          ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED`,
        [batchSize],
      );
      for (const item of outbox.rows) {
        if (item.topic === "create_tickets") {
          const created = await client.query(
            `INSERT INTO backend_tickets(booking_seat_id,ticket_code,created_at)
             SELECT bs.id, upper(replace(gen_random_uuid()::text,'-','')),$2
               FROM backend_booking_seats bs JOIN backend_bookings b ON b.id=bs.booking_id
              WHERE bs.booking_id=$1 AND b.state='paid'
             ON CONFLICT(booking_seat_id) DO NOTHING`,
            [item.aggregate_id, now],
          );
          tickets += created.rowCount ?? 0;
        } else if (item.topic === "issue_refund") {
          const refundRows = await client.query(
            "UPDATE backend_refunds SET status='paid' WHERE booking_id=$1 AND status='pending' RETURNING amount_poisha",
            [item.aggregate_id],
          );
          refunds += refundRows.rowCount ?? 0;
          if (refundRows.rowCount) {
            const total = await client.query(
              "SELECT COALESCE(sum(amount_poisha),0)::int AS total FROM backend_refunds WHERE booking_id=$1 AND status='paid'",
              [item.aggregate_id],
            );
            await client.query(
              `UPDATE backend_bookings SET refunded_poisha=$1,
                 state=CASE WHEN state='refund_pending' THEN 'refunded' ELSE state END
               WHERE id=$2`,
              [total.rows[0].total, item.aggregate_id],
            );
          }
        }
        await client.query("UPDATE backend_outbox_events SET processed_at=$2,attempts=attempts+1 WHERE id=$1", [item.id, now]);
      }
      return outbox.rowCount ?? 0;
    });
    if (!processed) break;
  }
  return { tickets, refunds };
}

export async function deliverFakeGatewayEvents(batchSize = 10): Promise<number> {
  const now = serverNow();
  const jobs = await transaction(async (client) => {
    const result = await client.query(
      `SELECT id,raw_body FROM backend_fake_gateway_events
        WHERE processed_at IS NULL AND deliver_at<=$2
          AND (claimed_at IS NULL OR claimed_at<=$2-interval '1 minute')
        ORDER BY deliver_at,id LIMIT $1 FOR UPDATE SKIP LOCKED`,
      [batchSize, now],
    );
    if (result.rowCount) {
      await client.query(
        "UPDATE backend_fake_gateway_events SET claimed_at=$2 WHERE id=ANY($1::bigint[])",
        [result.rows.map((row) => row.id), now],
      );
    }
    return result.rows;
  });
  let delivered = 0;
  for (const job of jobs) {
    const body = Buffer.from(job.raw_body);
    const timestamp = String(Math.floor(serverNow().getTime() / 1000));
    try {
      await receiveWebhook(body, timestamp, signatureFor(timestamp, body));
      await defaultPool.query(
        "UPDATE backend_fake_gateway_events SET processed_at=$2,claimed_at=NULL WHERE id=$1",
        [job.id, serverNow()],
      );
      delivered++;
    } catch (error) {
      await defaultPool.query(
        "UPDATE backend_fake_gateway_events SET claimed_at=NULL WHERE id=$1 AND processed_at IS NULL",
        [job.id],
      );
      console.error("Could not deliver delayed fake payment:", error);
    }
  }
  return delivered;
}

export async function expireHolds(): Promise<number> {
  const now = serverNow();
  const changes = new Map<number, { revision: number; changes: Array<{ seat: string; state: string }> }>();
  const count = await transaction(async (client) => {
    const rowIds = await client.query(
      `SELECT DISTINCT r.id FROM backend_seat_allocations a JOIN backend_seats s ON s.id=a.seat_id
        JOIN backend_seat_rows r ON r.id=s.row_id
       WHERE a.status='held' AND a.expires_at<=$1 ORDER BY r.id`,
      [now],
    );
    const ids = rowIds.rows.map((row) => Number(row.id));
    if (ids.length) {
      await client.query(
        "SELECT id FROM backend_seat_rows WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE",
        [ids],
      );
      const expired = await client.query(
        `DELETE FROM backend_seat_allocations a USING backend_seats s,backend_seat_rows r
          WHERE a.seat_id=s.id AND s.row_id=r.id AND r.id=ANY($1::bigint[])
            AND a.status='held' AND a.expires_at<=$2
          RETURNING r.event_id,r.label,s.number`,
        [ids, now],
      );
      const grouped = new Map<number, string[]>();
      for (const seat of expired.rows) {
        const eventId = Number(seat.event_id);
        const list = grouped.get(eventId) ?? [];
        list.push(`${seat.label}-${seat.number}`);
        grouped.set(eventId, list);
      }
      for (const [eventId, labels] of grouped) {
        const revision = await client.query(
          "UPDATE backend_events SET seat_revision=seat_revision+1 WHERE id=$1 RETURNING seat_revision",
          [eventId],
        );
        changes.set(eventId, {
          revision: Number(revision.rows[0].seat_revision),
          changes: labels.map((seat) => ({ seat, state: "available" })),
        });
      }
      await client.query(
        "UPDATE backend_bookings SET state='expired' WHERE state='awaiting_payment' AND expires_at<=$1",
        [now],
      );
      return expired.rowCount ?? 0;
    }
    await client.query(
      "UPDATE backend_bookings SET state='expired' WHERE state='awaiting_payment' AND expires_at<=$1",
      [now],
    );
    return 0;
  });
  for (const [eventId, change] of changes) await publishSeatChange(eventId, change);
  return count;
}
