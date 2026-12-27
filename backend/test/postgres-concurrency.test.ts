import assert from "node:assert/strict";
import { test } from "node:test";
import crypto from "node:crypto";

const databaseUrl = process.env.TEST_DATABASE_URL;

test("PostgreSQL TC01-TC07, TC13-TC21 transactional acceptance", { skip: !databaseUrl }, async () => {
  process.env.DATABASE_URL = databaseUrl!;
  process.env.DISABLE_REDIS_PUBLISH = "1";
  const { pool, migrate } = await import("../src/db");
  const { createHold, HoldError, WebhookError, receiveWebhook, signatureFor, processOutbox, cancelBookingSeats } = await import("../src/domain");
  const { serverNow, setClockForTests } = await import("../src/clock");
  const { createApp } = await import("../src/app");
  const { config } = await import("../src/config");
  const sessionModule = await import("express-session");
  const cookieSignature = await import("cookie-signature");
  const { WebSocket: WebSocketClient } = await import("ws");
  const { attachSeatWebSockets } = await import("../src/websocket");
  await migrate();
  const token = crypto.randomUUID().replaceAll("-", "");
  const organizer = await pool.query(
    `INSERT INTO backend_users(email,password_hash,role) VALUES($1,'unused','organizer') RETURNING id`,
    [`organizer-${token}@test.local`],
  );
  const userIds = await pool.query(
    `INSERT INTO backend_users(email,password_hash,role)
     SELECT 'customer-'||$1||'-'||n||'@test.local','unused','customer'
       FROM generate_series(0,49) n RETURNING id`,
    [token],
  );
  const isHttpError = (error: unknown, status: number): error is Error & { status: number; body: Record<string, unknown> } =>
    error instanceof Error && "status" in error && error.status === status && "body" in error;
  const event = await pool.query(
    `INSERT INTO backend_events(organizer_id,name,starts_at) VALUES($1,$2,'2027-01-15T13:00:00Z') RETURNING id`,
    [organizer.rows[0].id, `concurrency-${token}`],
  );
  const eventId = Number(event.rows[0].id);
  await pool.query("INSERT INTO backend_event_rules(event_id) VALUES($1)", [eventId]);
  const section = await pool.query(
    "INSERT INTO backend_sections(event_id,code,name,price_poisha) VALUES($1,'TEST','Test',225000) RETURNING id",
    [eventId],
  );
  const rowIds = new Map<string, number>();
  for (const label of ["C", "D", "E", "F", "G", "H", "J", "K"]) {
    const row = await pool.query(
      `INSERT INTO backend_seat_rows(event_id,section_id,label,seat_count,sort_order)
       VALUES($1,$2,$3,12,$4) RETURNING id`,
      [eventId, section.rows[0].id, label, label.charCodeAt(0)],
    );
    rowIds.set(label, Number(row.rows[0].id));
    await pool.query(
      "INSERT INTO backend_seats(row_id,number) SELECT $1,n FROM generate_series(1,12) n",
      [row.rows[0].id],
    );
  }
  const removeBooking = async (id: number) => {
    await pool.query("DELETE FROM backend_bookings WHERE id=$1", [id]);
  };
  const expectHoldError = async (action: Promise<unknown>, status: number) => {
    await assert.rejects(action, (error: unknown) => isHttpError(error, status));
  };
  const makePaidFixture = async (userId: number, labels: string[], key: string) => {
    const hold = await createHold(userId, eventId, labels, key, null);
    await pool.query("UPDATE backend_seat_allocations SET status='sold' WHERE booking_id=$1", [hold.id]);
    await pool.query("UPDATE backend_bookings SET state='paid' WHERE id=$1", [hold.id]);
    return hold.id;
  };
  const postWebhook = async (bookingId: number, eventName: string, type: string, timestamp: string) => {
    const booking = await pool.query("SELECT payment_ref,payable_bdt FROM backend_bookings WHERE id=$1", [bookingId]);
    const body = Buffer.from(JSON.stringify({
      event_id: eventName,
      type,
      payment_ref: booking.rows[0].payment_ref,
      amount: booking.rows[0].payable_bdt,
    }));
    return { body, result: await receiveWebhook(body, timestamp, signatureFor(timestamp, body)) };
  };
  try {
    const userIdsAsNumbers = userIds.rows.map((row) => Number(row.id));

    // TC01: seat count validation happens before availability or pricing.
    await expectHoldError(
      createHold(userIdsAsNumbers[0], eventId, Array.from({ length: 7 }, (_, index) => `C-${index + 1}`), `tc01-${token}`, null),
      400,
    );

    // TC02: reject a new lonely seat, then accept the adjacent replacement.
    const cSold = await makePaidFixture(userIdsAsNumbers[40], ["C-1", "C-2", "C-3", "C-4"], `tc02-sold-${token}`);
    const first = await createHold(userIdsAsNumbers[0], eventId, ["C-6", "C-7"], `tc02-first-${token}`, null)
      .then(() => null, (error: unknown) => error);
    assert.ok(isHttpError(first, 409));
    assert.deepEqual((first.body.violations as { seats: string[] }[]).map((item) => item.seats), [["C-5"]]);
    const second = await createHold(userIdsAsNumbers[1], eventId, ["C-5", "C-6"], `tc02-second-${token}`, null);
    await removeBooking(second.id);
    await removeBooking(cSold);

    // TC03: return both newly stranded neighbors in one response.
    const third = await createHold(userIdsAsNumbers[0], eventId, ["D-2", "D-3", "D-5"], `tc03-${token}`, null)
      .then(() => null, (error: unknown) => error);
    assert.ok(isHttpError(third, 409));
    assert.deepEqual((third.body.violations as { seats: string[] }[]).map((item) => item.seats), [["D-1"], ["D-4"]]);

    // TC04: a seat that was already lonely before this request remains bookable.
    const fFixture = await createHold(userIdsAsNumbers[40], eventId, ["F-1", "F-2", "F-3"], `tc04-fixture-${token}`, null);
    await pool.query("DELETE FROM backend_seat_allocations WHERE booking_id=$1 AND seat_id IN (SELECT id FROM backend_seats s JOIN backend_seat_rows r ON r.id=s.row_id WHERE r.label='F' AND s.number=2)", [fFixture.id]);
    await pool.query("DELETE FROM backend_booking_seats WHERE booking_id=$1 AND seat_id IN (SELECT id FROM backend_seats s JOIN backend_seat_rows r ON r.id=s.row_id WHERE r.label='F' AND s.number=2)", [fFixture.id]);
    await pool.query("UPDATE backend_seat_allocations SET status='sold' WHERE booking_id=$1", [fFixture.id]);
    await pool.query("UPDATE backend_bookings SET state='paid' WHERE id=$1", [fFixture.id]);
    const fTwo = await createHold(userIdsAsNumbers[0], eventId, ["F-2"], `tc04-${token}`, null);
    await removeBooking(fTwo.id);
    await removeBooking(fFixture.id);

    // TC05: fifty distinct PostgreSQL connections contend for the same seats.
    const outcomes = await Promise.all(userIds.rows.map(async (user, index) => {
      try {
        const hold = await createHold(Number(user.id), eventId, ["C-1", "C-2"], `tc05-${token}-${index}`, null);
        return { success: true, id: hold.id };
      } catch (error) {
        if (error instanceof HoldError) return { success: false, error };
        throw error;
      }
    }));
    assert.equal(outcomes.filter((result) => result.success).length, 1);
    for (const result of outcomes.filter((entry) => !entry.success)) {
      const error = (result as { error: Error & { status: number; body: Record<string, unknown> } }).error;
      assert.equal(error.status, 409);
      assert.deepEqual(error.body.taken, ["C-1", "C-2"]);
    }
    await removeBooking((outcomes.find((result) => result.success) as { id: number }).id);

    // TC06 and TC07 race repeatedly; row locks are acquired in stable order.
    for (let iteration = 0; iteration < 20; iteration++) {
      const users = userIds.rows.slice(iteration * 2, iteration * 2 + 2);
      const race = await Promise.all([
        createHold(Number(users[0].id), eventId, ["E-1", "E-2"], `tc06-a-${token}-${iteration}`, null).then((value) => ({ id: value.id })).catch((error) => ({ error })),
        createHold(Number(users[1].id), eventId, ["E-4", "E-5"], `tc06-b-${token}-${iteration}`, null).then((value) => ({ id: value.id })).catch((error) => ({ error })),
      ]);
      assert.equal(race.filter((item) => "id" in item).length, 1, `TC06 iteration ${iteration}`);
      const loser = race.find((item): item is { error: unknown } => "error" in item);
      assert.ok(loser && isHttpError(loser.error, 409), `TC06 must reject the losing request as a conflict`);
      const activeLabels = await pool.query(
        `SELECT r.label || '-' || s.number AS label FROM backend_seat_allocations a
           JOIN backend_seats s ON s.id=a.seat_id JOIN backend_seat_rows r ON r.id=s.row_id
          WHERE a.event_id=$1 AND r.label='E' ORDER BY s.number`,
        [eventId],
      );
      const taken = new Set(activeLabels.rows.map((row) => row.label as string));
      assert.equal(taken.has("E-3"), false);
      for (let seatNumber = 1; seatNumber <= 12; seatNumber++) {
        if (taken.has(`E-${seatNumber}`)) continue;
        const wasAlreadyLonely = seatNumber === 3 && (
          (taken.has("E-2") && taken.has("E-4"))
        );
        const lonely = (seatNumber === 1 || taken.has(`E-${seatNumber - 1}`)) &&
          (seatNumber === 12 || taken.has(`E-${seatNumber + 1}`));
        assert.ok(!lonely || wasAlreadyLonely, `TC06 left E-${seatNumber} lonely`);
      }
      for (const winner of race.filter((item): item is { id: number } => "id" in item)) await removeBooking(winner.id);
      assert.equal(
        Number((await pool.query(
          "SELECT count(*)::int AS count FROM backend_seat_allocations WHERE event_id=$1 AND seat_id IN (SELECT id FROM backend_seats WHERE row_id=$2)",
          [eventId, rowIds.get("E")],
        )).rows[0].count),
        0,
      );
    }

    for (let iteration = 0; iteration < 20; iteration++) {
      const users = userIds.rows.slice(iteration * 2, iteration * 2 + 2);
      const choices = [
        ["D-1", "D-2", "D-3"],
        ["D-3", "D-2", "D-1"],
      ];
      const race = await Promise.all(choices.map((seats, index) =>
        createHold(Number(users[index].id), eventId, seats, `tc07-${token}-${iteration}-${index}`, null)
          .then((value) => ({ id: value.id }))
          .catch((error) => ({ error })),
      ));
      assert.equal(race.filter((item) => "id" in item).length, 1, `TC07 iteration ${iteration}`);
      const loser = race.find((item): item is { error: unknown } => "error" in item);
      assert.ok(loser && isHttpError(loser.error, 409), `TC07 must reject the losing request without a deadlock or server error`);
      assert.deepEqual(loser.error.body.taken, ["D-1", "D-2", "D-3"]);
      for (const winner of race.filter((item): item is { id: number } => "id" in item)) await removeBooking(winner.id);
    }

    // TC14: seat reuse is based on the server clock, not the expiry worker.
    const frozen = new Date("2026-12-27T16:00:00Z");
    setClockForTests(frozen);
    const expiryHold = await createHold(userIdsAsNumbers[0], eventId, ["H-10", "H-11"], `tc14-old-${token}`, null);
    setClockForTests(new Date(frozen.getTime() + 8 * 60_000));
    const reclaimed = await createHold(userIdsAsNumbers[1], eventId, ["H-10", "H-11"], `tc14-new-${token}`, null);
    assert.notEqual(reclaimed.id, expiryHold.id);
    await removeBooking(reclaimed.id);

    // TC15: an identical idempotency retry returns its original booking.
    setClockForTests(frozen);
    const idemFirst = await createHold(userIdsAsNumbers[0], eventId, ["H-8", "H-9"], `tc15-${token}`, null);
    const idemSecond = await createHold(userIdsAsNumbers[0], eventId, ["H-9", "H-8"], `tc15-${token}`, null);
    assert.equal(idemSecond.id, idemFirst.id);
    assert.equal(idemSecond.replay, true);
    await removeBooking(idemFirst.id);

    // TC16: concurrent duplicate success deliveries produce one ticket.
    const paidHold = await createHold(userIdsAsNumbers[0], eventId, ["F-5", "F-6"], `payment-${token}`, null);
    const booking = await pool.query(
      "SELECT payment_ref,payable_bdt FROM backend_bookings WHERE id=$1",
      [paidHold.id],
    );
    const body = Buffer.from(JSON.stringify({
      event_id: `evt-${token}`,
      type: "payment.succeeded",
      payment_ref: booking.rows[0].payment_ref,
      amount: booking.rows[0].payable_bdt,
    }));
    const timestamp = String(Math.floor(serverNow().getTime() / 1000));
    const deliveries = await Promise.all(Array.from({ length: 3 }, () =>
      receiveWebhook(body, timestamp, signatureFor(timestamp, body)),
    ));
    assert.ok(deliveries.every((delivery) => delivery.state === "paid"));
    await processOutbox();
    const ticketCount = await pool.query(
      `SELECT count(*)::int AS count FROM backend_tickets t JOIN backend_booking_seats bs ON bs.id=t.booking_seat_id
        WHERE bs.booking_id=$1`,
      [paidHold.id],
    );
    assert.equal(ticketCount.rows[0].count, 2);
    // TC17: a later failure cannot undo an earlier successful payment.
    await postWebhook(paidHold.id, `failed-after-success-${token}`, "payment.failed", timestamp);
    assert.equal((await pool.query("SELECT state FROM backend_bookings WHERE id=$1", [paidHold.id])).rows[0].state, "paid");
    await assert.rejects(
      pool.query("UPDATE backend_bookings SET state='expired' WHERE id=$1", [paidHold.id]),
      { code: "23514" },
    );

    // TC13: database cancellation uses the 90% boundary and the 50% tier one second later.
    const refundBoundary = new Date("2027-01-12T13:00:00Z");
    setClockForTests(refundBoundary);
    const boundaryHold = await createHold(userIdsAsNumbers[8], eventId, ["C-8", "C-9"], `tc13-boundary-${token}`, null);
    const boundaryTimestamp = String(Math.floor(serverNow().getTime() / 1000));
    await postWebhook(boundaryHold.id, `tc13-paid-a-${token}`, "payment.succeeded", boundaryTimestamp);
    const boundarySeat = await pool.query(
      `SELECT bs.net_poisha,bs.seat_id FROM backend_booking_seats bs JOIN backend_seats s ON s.id=bs.seat_id
        JOIN backend_seat_rows r ON r.id=s.row_id WHERE bs.booking_id=$1 AND r.label='C' AND s.number=8`,
      [boundaryHold.id],
    );
    const boundaryRefund = await cancelBookingSeats(boundaryHold.id, userIdsAsNumbers[8], ["C-8"]);
    assert.equal(boundaryRefund, Math.floor((boundarySeat.rows[0].net_poisha * 9000 + 5000) / 10000));
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM backend_seat_allocations WHERE booking_id=$1 AND seat_id=$2", [boundaryHold.id, boundarySeat.rows[0].seat_id])).rows[0].count, 0);

    setClockForTests(new Date(refundBoundary.getTime() + 1000));
    const afterBoundary = await createHold(userIdsAsNumbers[9], eventId, ["D-8", "D-9"], `tc13-after-${token}`, null);
    const afterTimestamp = String(Math.floor(serverNow().getTime() / 1000));
    await postWebhook(afterBoundary.id, `tc13-paid-b-${token}`, "payment.succeeded", afterTimestamp);
    const afterSeat = await pool.query(
      `SELECT bs.net_poisha FROM backend_booking_seats bs JOIN backend_seats s ON s.id=bs.seat_id
        JOIN backend_seat_rows r ON r.id=s.row_id WHERE bs.booking_id=$1 AND r.label='D' AND s.number=8`,
      [afterBoundary.id],
    );
    const afterRefund = await cancelBookingSeats(afterBoundary.id, userIdsAsNumbers[9], ["D-8"]);
    assert.equal(afterRefund, Math.floor((afterSeat.rows[0].net_poisha * 5000 + 5000) / 10000));

    // TC18: if another buyer owns a seat when payment arrives late, queue a full refund.
    const lateHold = await createHold(userIdsAsNumbers[2], eventId, ["G-8", "G-9"], `tc18-late-${token}`, null);
    setClockForTests(new Date(frozen.getTime() + 9 * 60_000));
    const newOwner = await createHold(userIdsAsNumbers[3], eventId, ["G-8", "G-9"], `tc18-owner-${token}`, null);
    const latePaymentTime = String(Math.floor(serverNow().getTime() / 1000));
    const late = await postWebhook(lateHold.id, `tc18-event-${token}`, "payment.succeeded", latePaymentTime);
    assert.equal(late.result.state, "refund_pending");
    assert.equal((await pool.query("SELECT booking_id FROM backend_seat_allocations WHERE event_id=$1 AND seat_id IN (SELECT id FROM backend_seats s JOIN backend_seat_rows r ON r.id=s.row_id WHERE r.label='G' AND s.number IN (8,9)) LIMIT 1", [eventId])).rows[0].booking_id, newOwner.id);
    await processOutbox();
    assert.equal((await pool.query("SELECT state,refunded_poisha FROM backend_bookings WHERE id=$1", [lateHold.id])).rows[0].state, "refunded");

    // TC19: bad signatures and stale timestamps are recorded but do not alter payment state.
    setClockForTests(frozen);
    const signatureHold = await createHold(userIdsAsNumbers[4], eventId, ["J-8", "J-9"], `tc19-${token}`, null);
    const signatureBooking = await pool.query("SELECT payment_ref,payable_bdt FROM backend_bookings WHERE id=$1", [signatureHold.id]);
    const signatureBody = Buffer.from(JSON.stringify({
      event_id: `tc19-bad-${token}`, type: "payment.succeeded",
      payment_ref: signatureBooking.rows[0].payment_ref, amount: signatureBooking.rows[0].payable_bdt,
    }));
    const goodTimestamp = String(Math.floor(frozen.getTime() / 1000));
    const goodSignature = signatureFor(goodTimestamp, signatureBody);
    const badSignature = `${goodSignature[0] === "0" ? "1" : "0"}${goodSignature.slice(1)}`;
    await assert.rejects(receiveWebhook(signatureBody, goodTimestamp, badSignature), (error: unknown) =>
      error instanceof WebhookError && error.status === 401,
    );
    const oldTimestamp = String(Number(goodTimestamp) - 360);
    await assert.rejects(receiveWebhook(signatureBody, oldTimestamp, signatureFor(oldTimestamp, signatureBody)), (error: unknown) =>
      error instanceof WebhookError && error.status === 401,
    );
    assert.equal((await pool.query("SELECT state FROM backend_bookings WHERE id=$1", [signatureHold.id])).rows[0].state, "awaiting_payment");

    // TC20: ownership checks conceal another customer's booking and deny customer reports.
    const ownHold = await createHold(userIdsAsNumbers[5], eventId, ["K-8", "K-9"], `tc20-own-${token}`, null);
    const testSessionStore = new sessionModule.default.MemoryStore();
    const { app } = createApp({ db: pool, sessionStore: testSessionStore });
    const httpServer = app.listen(0);
    const listeners = new Map<string, (message: string) => void>();
    const subscriber = {
      subscribe: async (channel: string, listener: (message: string) => void) => { listeners.set(channel, listener); },
      unsubscribe: async (channel: string) => { listeners.delete(channel); },
    };
    const websocketServer = attachSeatWebSockets(httpServer, subscriber, testSessionStore, pool);
    try {
      await new Promise<void>((resolve) => httpServer.once("listening", resolve));
      const address = httpServer.address();
      assert.ok(address && typeof address !== "string");
      const sessionId = crypto.randomUUID();
      const cookieHeader = `ticketing.sid=s:${cookieSignature.default.sign(sessionId, config.sessionSecret)}`;
      await new Promise<void>((resolve, reject) => testSessionStore.set(sessionId, {
        cookie: { originalMaxAge: 60_000, expires: new Date(frozen.getTime() + 60_000), secure: false, httpOnly: true, path: "/", sameSite: "lax" },
        userId: userIdsAsNumbers[6],
        csrfToken: "test-csrf-token",
      }, (error) => error ? reject(error) : resolve()));
      const base = `http://127.0.0.1:${address.port}`;
      const hidden = await fetch(`${base}/api/bookings/${ownHold.id}/`, { headers: { Cookie: cookieHeader } });
      assert.equal(hidden.status, 404);
      const forbidden = await fetch(`${base}/api/events/${eventId}/reports/`, { headers: { Cookie: cookieHeader } });
      assert.equal(forbidden.status, 403);

      // TC21: reconnecting receives a current snapshot after missing seat updates.
      const openSocketWithSnapshot = async () => {
        const ws = new WebSocketClient(`ws://127.0.0.1:${address.port}/ws/events/${eventId}/seats/`, {
          headers: { Cookie: cookieHeader },
        });
        const initial = new Promise<Record<string, unknown>>((resolve, reject) => {
          ws.once("message", (raw) => resolve(JSON.parse(raw.toString()) as Record<string, unknown>));
          ws.once("error", reject);
        });
        await new Promise<void>((resolve, reject) => {
          ws.once("open", resolve);
          ws.once("error", reject);
        });
        return { ws, snapshot: await initial };
      };
      const firstConnection = await openSocketWithSnapshot();
      assert.equal(firstConnection.snapshot.type, "snapshot");
      const firstRevision = Number(firstConnection.snapshot.revision);
      await new Promise<void>((resolve) => {
        firstConnection.ws.once("close", () => resolve());
        firstConnection.ws.close();
      });
      const offlineHold = await createHold(userIdsAsNumbers[6], eventId, ["K-3", "K-4"], `tc21-offline-${token}`, null);
      const reconnected = await openSocketWithSnapshot();
      const freshSnapshot = reconnected.snapshot as { revision: number; seats: { label: string; state: string }[] };
      assert.ok(freshSnapshot.revision > firstRevision);
      assert.equal(freshSnapshot.seats.find((seat) => seat.label === "K-3")?.state, "held");
      assert.equal(freshSnapshot.seats.find((seat) => seat.label === "K-4")?.state, "held");
      await new Promise<void>((resolve) => {
        reconnected.ws.once("close", () => resolve());
        reconnected.ws.close();
      });
      await removeBooking(offlineHold.id);
    } finally {
      websocketServer.close();
      await new Promise<void>((resolve, reject) => httpServer.close((error) => error ? reject(error) : resolve()));
    }
    setClockForTests(null);
  } finally {
    setClockForTests(null);
    await pool.query("DELETE FROM backend_fake_gateway_events WHERE booking_id IN (SELECT id FROM backend_bookings WHERE event_id=$1)", [eventId]);
    await pool.query("DELETE FROM backend_payment_webhook_events WHERE payment_ref IN (SELECT payment_ref FROM backend_bookings WHERE event_id=$1)", [eventId]);
    await pool.query("DELETE FROM backend_refunds WHERE booking_id IN (SELECT id FROM backend_bookings WHERE event_id=$1)", [eventId]);
    await pool.query("DELETE FROM backend_outbox_events WHERE aggregate_id IN (SELECT id FROM backend_bookings WHERE event_id=$1)", [eventId]);
    await pool.query(
      "DELETE FROM backend_tickets WHERE booking_seat_id IN (SELECT id FROM backend_booking_seats WHERE booking_id IN (SELECT id FROM backend_bookings WHERE event_id=$1))",
      [eventId],
    );
    await pool.query("DELETE FROM backend_bookings WHERE event_id=$1", [eventId]);
    await pool.query("DELETE FROM backend_events WHERE id=$1", [eventId]);
    await pool.query("DELETE FROM backend_users WHERE id=$1 OR id=ANY($2::bigint[])", [
      organizer.rows[0].id,
      userIds.rows.map((row) => row.id),
    ]);
    await pool.end();
  }
});
