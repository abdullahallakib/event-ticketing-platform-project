import crypto from "node:crypto";
import express, { NextFunction, Request, Response } from "express";
import session from "express-session";
import { RedisStore } from "connect-redis";
import { createClient, RedisClientType } from "redis";
import { Pool } from "pg";
import { config } from "./config";
import { serverNow } from "./clock";
import { pool, transaction } from "./db";
import {
  Account,
  bookingPayload,
  cancelBookingSeats,
  createHold,
  HoldError,
  processOutbox,
  receiveWebhook,
  seatSnapshot,
  signatureFor,
  WebhookError,
} from "./domain";
import { money } from "./pricing";

declare module "express-session" {
  interface SessionData {
    userId?: number;
    csrfToken?: string;
  }
}

declare global {
  namespace Express {
    interface Request {
      account?: Account;
    }
  }
}

export type AppDependencies = {
  db?: Pool;
  redis?: RedisClientType;
  sessionStore?: session.Store;
};

const asyncRoute = (handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => { void handler(req, res, next).catch(next); };

export function createApp(dependencies: AppDependencies = {}) {
  const app = express();
  const db = dependencies.db ?? pool;
  const redis = dependencies.redis ?? createClient({ url: config.redisUrl });
  const store = dependencies.sessionStore ?? new RedisStore({ client: redis });
  const sessionMiddleware = session({
    name: "ticketing.sid",
    secret: config.sessionSecret,
    store,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: "lax",
      secure: config.secureCookies,
      maxAge: 7 * 24 * 60 * 60 * 1000,
    },
  });
  app.disable("x-powered-by");
  app.use(sessionMiddleware);

  const csrf = (req: Request, res: Response, next: NextFunction) => {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method) || req.path === "/webhooks/payment/") return next();
    const sent = req.get("X-CSRFToken") ?? "";
    const expected = req.session.csrfToken ?? "";
    const valid = sent.length === expected.length && expected.length > 0 &&
      crypto.timingSafeEqual(Buffer.from(sent), Buffer.from(expected));
    if (!valid) return res.status(403).json({ error: "CSRF verification failed." });
    next();
  };
  app.use(csrf);

  const requireAccount = asyncRoute(async (req, res, next) => {
    if (!req.session.userId) return res.status(401).json({ error: "Authentication required." });
    const result = await db.query(
      "SELECT id,email,role FROM backend_users WHERE id=$1",
      [req.session.userId],
    );
    if (!result.rowCount) {
      req.session.destroy(() => undefined);
      return res.status(401).json({ error: "Authentication required." });
    }
    req.account = { id: Number(result.rows[0].id), email: result.rows[0].email, role: result.rows[0].role };
    next();
  });
  const requireRole = (role: Account["role"]) => [
    requireAccount,
    (req: Request, res: Response, next: NextFunction) => {
      if (req.account?.role !== role) return res.status(403).json({ error: `${role === "customer" ? "Customer" : "Organizer"} access required.` });
      next();
    },
  ];

  app.get("/health/", (_req, res) => res.json({ ok: true }));
  app.get("/api/csrf/", (req, res) => {
    req.session.csrfToken ??= crypto.randomBytes(32).toString("hex");
    res.json({ csrfToken: req.session.csrfToken });
  });
  app.get("/api/session/", (req, res) => {
    if (!req.session.userId) return res.json({ authenticated: false });
    void db.query("SELECT id,email,role FROM backend_users WHERE id=$1", [req.session.userId])
      .then(({ rows }) => {
        if (!rows.length) return res.json({ authenticated: false });
        return res.json({
          authenticated: true,
          user: { id: Number(rows[0].id), email: rows[0].email, role: rows[0].role },
        });
      }).catch((error) => res.status(500).json({ error: "Could not load session." }));
  });
  app.post("/api/session/", express.json(), asyncRoute(async (req, res) => {
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    const result = await db.query(
      "SELECT id,email,role,password_hash FROM backend_users WHERE lower(email)=lower($1)",
      [email],
    );
    const bcrypt = await import("bcryptjs");
    if (!result.rowCount || !(await bcrypt.compare(password, result.rows[0].password_hash))) {
      return res.status(401).json({ error: "Email or password is incorrect." });
    }
    await new Promise<void>((resolve, reject) => req.session.regenerate((error) => error ? reject(error) : resolve()));
    req.session.userId = Number(result.rows[0].id);
    req.session.csrfToken = crypto.randomBytes(32).toString("hex");
    await new Promise<void>((resolve, reject) => req.session.save((error) => error ? reject(error) : resolve()));
    res.json({
      authenticated: true,
      user: { id: Number(result.rows[0].id), email: result.rows[0].email, role: result.rows[0].role },
    });
  }));
  app.delete("/api/session/", requireAccount, (req, res) => {
    req.session.destroy((error) => {
      if (error) return res.status(500).json({ error: "Could not end session." });
      res.clearCookie("ticketing.sid", { httpOnly: true, sameSite: "lax", secure: config.secureCookies });
      res.status(204).end();
    });
  });

  app.get("/api/events/", requireAccount, asyncRoute(async (req, res) => {
    const result = req.account!.role === "organizer"
      ? await db.query(
          `SELECT e.id,e.name,e.starts_at,count(s.id)::int AS seat_count
             FROM backend_events e LEFT JOIN backend_seat_rows r ON r.event_id=e.id
             LEFT JOIN backend_seats s ON s.row_id=r.id
            WHERE e.organizer_id=$1 GROUP BY e.id ORDER BY e.starts_at`,
          [req.account!.id],
        )
      : await db.query(
          `SELECT e.id,e.name,e.starts_at,count(s.id)::int AS seat_count
             FROM backend_events e LEFT JOIN backend_seat_rows r ON r.event_id=e.id
             LEFT JOIN backend_seats s ON s.row_id=r.id
            GROUP BY e.id ORDER BY e.starts_at`,
        );
    res.json(result.rows.map((row) => ({
      id: Number(row.id), name: row.name, starts_at: new Date(row.starts_at).toISOString(), seat_count: row.seat_count,
    })));
  }));
  app.get("/api/events/:id/seats/", requireAccount, asyncRoute(async (req, res) => {
    const id = positiveId(String(req.params.id));
    if (!id) return res.status(404).json({ error: "Event not found." });
    const event = await db.query("SELECT organizer_id FROM backend_events WHERE id=$1", [id]);
    if (!event.rowCount) return res.status(404).json({ error: "Event not found." });
    if (req.account!.role === "organizer" && Number(event.rows[0].organizer_id) !== req.account!.id) {
      return res.status(403).json({ error: "You cannot view this event." });
    }
    const snapshot = await seatSnapshot(id);
    res.json(snapshot);
  }));
  app.post("/api/events/:id/holds/", ...requireRole("customer"), express.json(), asyncRoute(async (req, res) => {
    const key = req.get("Idempotency-Key") ?? "";
    if (!key || key.length > 128) return res.status(400).json({ error: "A valid Idempotency-Key header is required." });
    if (!Array.isArray(req.body?.seats) || req.body.seats.some((seat: unknown) => typeof seat !== "string")) {
      return res.status(400).json({ error: "Seats must be a list of seat labels." });
    }
    if (req.body.coupon !== undefined && req.body.coupon !== null && typeof req.body.coupon !== "string") {
      return res.status(400).json({ error: "Coupon must be a string." });
    }
    const eventId = positiveId(String(req.params.id));
    if (!eventId) return res.status(404).json({ error: "Event not found." });
    const rules = await db.query("SELECT hold_rate_per_minute FROM backend_event_rules WHERE event_id=$1", [eventId]);
    if (!rules.rowCount) {
      const event = await db.query("SELECT id FROM backend_events WHERE id=$1", [eventId]);
      return res.status(event.rowCount ? 500 : 404).json({ error: event.rowCount ? "Event rules are not configured." : "Event not found." });
    }
    const keyName = `ticketing:hold-rate:${req.account!.id}:${eventId}:${Math.floor(serverNow().getTime() / 60_000)}`;
    const count = await redis.incr(keyName);
    if (count === 1) await redis.expire(keyName, 61);
    if (count > rules.rows[0].hold_rate_per_minute) {
      return res.status(429).json({ error: "Request was throttled. Try again in a minute." });
    }
    try {
      const hold = await createHold(
        req.account!.id, eventId, req.body.seats, key, req.body.coupon ?? null, db,
      );
      const payload = await bookingPayload(hold.id);
      return res.status(hold.replay ? 200 : 201).json({ hold: payload, idempotent_replay: hold.replay });
    } catch (error) {
      if (error instanceof HoldError) return res.status(error.status).json(error.body);
      throw error;
    }
  }));
  app.get("/api/bookings/", ...requireRole("customer"), asyncRoute(async (req, res) => {
    const result = await db.query(
      `SELECT id FROM backend_bookings WHERE customer_id=$1 ORDER BY created_at DESC,id DESC LIMIT 100`,
      [req.account!.id],
    );
    const bookings = await Promise.all(result.rows.map((row) => bookingPayload(Number(row.id))));
    res.json(bookings);
  }));
  app.get("/api/bookings/:id/", requireAccount, asyncRoute(async (req, res) => {
    const bookingId = positiveId(String(req.params.id));
    if (!bookingId) return res.status(404).json({ error: "Booking not found." });
    const booking = await bookingPayload(bookingId, req.account!.id);
    if (!booking) return res.status(404).json({ error: "Booking not found." });
    res.json(booking);
  }));
  app.post("/api/bookings/:id/cancel/", ...requireRole("customer"), express.json(), asyncRoute(async (req, res) => {
    const bookingId = positiveId(String(req.params.id));
    if (!bookingId) return res.status(404).json({ error: "Booking not found." });
    try {
      const refundPoisha = await cancelBookingSeats(bookingId, req.account!.id, req.body?.seats ?? []);
      const booking = await bookingPayload(bookingId, req.account!.id);
      if (!booking) return res.status(404).json({ error: "Booking not found." });
      res.json({ refund_poisha: refundPoisha, refund_bdt: money(refundPoisha), booking });
    } catch (error) {
      if (error instanceof HoldError) return res.status(error.status).json(error.body);
      throw error;
    }
  }));
  app.post("/api/bookings/:id/simulate-payment/", ...requireRole("customer"), express.json(), asyncRoute(async (req, res) => {
    const bookingId = positiveId(String(req.params.id));
    if (!bookingId) return res.status(404).json({ error: "Booking not found." });
    const bookingResult = await db.query(
      "SELECT * FROM backend_bookings WHERE id=$1 AND customer_id=$2",
      [bookingId, req.account!.id],
    );
    if (!bookingResult.rowCount) return res.status(404).json({ error: "Booking not found." });
    const booking = bookingResult.rows[0];
    const action = req.body?.action;
    if (!["succeed", "fail", "duplicate", "late"].includes(action)) {
      return res.status(400).json({ error: "Choose succeed, fail, duplicate, or late." });
    }
    const payload = {
      event_id: `evt_${crypto.randomUUID().replaceAll("-", "")}`,
      type: action === "fail" ? "payment.failed" : "payment.succeeded",
      payment_ref: booking.payment_ref,
      amount: booking.payable_bdt,
    };
    const body = Buffer.from(JSON.stringify(payload));
    if (action === "late") {
      const taskId = crypto.randomUUID();
      await db.query(
        `INSERT INTO backend_fake_gateway_events(booking_id,event_id,raw_body,deliver_at)
         VALUES($1,$2,$3,$4+make_interval(secs=>$5))`,
        [booking.id, payload.event_id, body, serverNow(), Math.max(0, config.fakePaymentDelaySeconds)],
      );
      return res.status(202).json({ queued: true, task_id: taskId, state: "waiting_for_gateway" });
    }
    const repeats = action === "duplicate" ? 3 : 1;
    let result: unknown;
    for (let attempt = 0; attempt < repeats; attempt++) {
      const timestamp = String(Math.floor(serverNow().getTime() / 1000));
      result = await receiveWebhook(body, timestamp, signatureFor(timestamp, body));
    }
    await processOutbox();
    res.json(result);
  }));

  app.post("/webhooks/payment/", express.raw({ type: "application/json", limit: "256kb" }), asyncRoute(async (req, res) => {
    try {
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
      const result = await receiveWebhook(body, req.get("X-Timestamp"), req.get("X-Signature"));
      await processOutbox();
      res.json(result);
    } catch (error) {
      if (error instanceof WebhookError) return res.status(error.status).json({ error: error.message });
      throw error;
    }
  }));

  app.get("/api/events/:id/reports/", ...requireRole("organizer"), asyncRoute(async (req, res) => {
    const eventId = positiveId(String(req.params.id));
    if (!eventId) return res.status(404).json({ error: "Event not found." });
    const eventResult = await db.query(
      "SELECT id FROM backend_events WHERE id=$1 AND organizer_id=$2",
      [eventId, req.account!.id],
    );
    if (!eventResult.rowCount) return res.status(404).json({ error: "Event not found." });
    const from = String(req.query.from ?? "");
    const to = String(req.query.to ?? "");
    const range = dateRange(from, to);
    if (!range) return res.status(400).json({ error: "Provide valid from and to dates (YYYY-MM-DD)." });
    const [startAt, endAt, startDay, endDay] = range;
    const dailyResult = await db.query(
      `SELECT timezone('Asia/Dhaka',created_at)::date::text AS date,count(*)::int AS bookings,
              COALESCE(sum(payable_bdt),0)::bigint AS revenue_bdt
         FROM backend_bookings WHERE event_id=$1 AND state='paid' AND created_at >= $2 AND created_at < $3
        GROUP BY 1 ORDER BY 1`,
      [eventId, startAt, endAt],
    );
    const dailyMap = new Map(dailyResult.rows.map((row) => [row.date, row]));
    const daily: Array<{ date: string; bookings: number; revenue_bdt: number }> = [];
    for (let date = startDay; date <= endDay; date = shiftDate(date, 1)) {
      const found = dailyMap.get(date);
      daily.push({ date, bookings: found?.bookings ?? 0, revenue_bdt: Number(found?.revenue_bdt ?? 0) });
    }
    const capacities = await db.query(
      `SELECT sec.id,sec.code,sec.name,COALESCE(sum(r.seat_count),0)::int AS capacity
         FROM backend_sections sec LEFT JOIN backend_seat_rows r ON r.section_id=sec.id
        WHERE sec.event_id=$1 GROUP BY sec.id ORDER BY sec.id`,
      [eventId],
    );
    const sold = await db.query(
      `SELECT r.section_id,count(*)::int AS sold FROM backend_booking_seats bs
         JOIN backend_bookings b ON b.id=bs.booking_id JOIN backend_seats s ON s.id=bs.seat_id
         JOIN backend_seat_rows r ON r.id=s.row_id
        WHERE b.event_id=$1 AND b.state='paid' AND bs.cancelled_at IS NULL GROUP BY r.section_id`,
      [eventId],
    );
    const soldMap = new Map(sold.rows.map((row) => [Number(row.section_id), row.sold]));
    const sections = capacities.rows.map((item) => {
      const soldCount = soldMap.get(Number(item.id)) ?? 0;
      return {
        code: item.code,
        name: item.name,
        capacity: item.capacity,
        sold: soldCount,
        occupancy_percent: item.capacity ? Math.round((soldCount * 10000) / item.capacity) / 100 : 0,
      };
    });
    const refundResult = await db.query(
      `SELECT COALESCE(sum(amount_poisha),0)::bigint AS total FROM backend_refunds
        WHERE status='paid' AND created_at >= $2 AND created_at < $3
          AND booking_id IN (SELECT id FROM backend_bookings WHERE event_id=$1)`,
      [eventId, startAt, endAt],
    );
    const limitRaw = Number(req.query.limit ?? 50);
    if (!Number.isInteger(limitRaw)) return res.status(400).json({ error: "Limit must be an integer from 1 to 100." });
    const limit = Math.min(Math.max(limitRaw, 1), 100);
    const filters = ["b.event_id=$1", "b.created_at >= $2", "b.created_at < $3"];
    const values: unknown[] = [eventId, startAt, endAt];
    if (typeof req.query.email === "string" && req.query.email.trim()) {
      const search = req.query.email.trim().toUpperCase().replace(/[\\%_]/g, "\\$&");
      values.push(search + "%");
      filters.push(`upper(u.email) LIKE $${values.length} ESCAPE '\\'`);
    }
    const state = String(req.query.state ?? "");
    const now = serverNow();
    if (state === "expired") {
      filters.push(`(b.state='expired' OR (b.state='awaiting_payment' AND b.expires_at <= $${values.push(now)}))`);
    } else if (state === "awaiting_payment") {
      filters.push(`b.state='awaiting_payment' AND b.expires_at > $${values.push(now)}`);
    } else if (state) {
      values.push(state);
      filters.push(`b.state=$${values.length}`);
    }
    if (req.query.cursor) {
      const cursor = decodeCursor(String(req.query.cursor));
      if (!cursor) return res.status(400).json({ error: "Invalid pagination cursor." });
      values.push(cursor.createdAt, cursor.id);
      filters.push(`(b.created_at,b.id) < ($${values.length - 1},$${values.length})`);
    }
    values.push(limit + 1);
    const bookingResult = await db.query(
      `SELECT b.id,u.email,b.state,b.status_reason,b.created_at,b.expires_at,b.payable_bdt
         FROM backend_bookings b JOIN backend_users u ON u.id=b.customer_id
        WHERE ${filters.join(" AND ")} ORDER BY b.created_at DESC,b.id DESC LIMIT $${values.length}`,
      values,
    );
    const hasMore = bookingResult.rows.length > limit;
    const page = bookingResult.rows.slice(0, limit);
    const last = page[page.length - 1];
    const nextCursor = hasMore && last
      ? Buffer.from(`${new Date(last.created_at).toISOString()}|${last.id}`).toString("base64url")
      : null;
    res.json({
      daily,
      sections,
      refunds_paid_poisha: Number(refundResult.rows[0].total),
      bookings: page.map((booking) => ({
        id: Number(booking.id),
        email: booking.email,
        state: booking.state === "awaiting_payment" && new Date(booking.expires_at) <= now ? "expired" : booking.state,
        reason: booking.status_reason,
        created_at: new Date(booking.created_at).toISOString(),
        payable_bdt: booking.payable_bdt,
      })),
      next_cursor: nextCursor,
    });
  }));

  app.use(express.json({ limit: "256kb" }));
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error(error);
    if (error instanceof SyntaxError) return res.status(400).json({ error: "Invalid JSON request body." });
    return res.status(500).json({ error: "Internal server error." });
  });
  return { app, redis, sessionStore: store, sessionMiddleware };
}

function validDate(value: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) &&
    new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}

function positiveId(raw: string): number | null {
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function shiftDate(value: string, days: number) {
  const date = new Date(`${value}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function dateRange(from: string, to: string): [Date, Date, string, string] | null {
  if (!validDate(from) || !validDate(to) || to < from) return null;
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
  if (days > 366) return null;
  const start = new Date(`${from}T00:00:00+06:00`);
  const end = new Date(`${shiftDate(to, 1)}T00:00:00+06:00`);
  return [start, end, from, to];
}

function decodeCursor(value: string): { createdAt: Date; id: number } | null {
  try {
    const [created, id] = Buffer.from(value, "base64url").toString("utf8").split("|");
    const createdAt = new Date(created);
    const parsedId = Number(id);
    if (!Number.isFinite(createdAt.getTime()) || !Number.isSafeInteger(parsedId)) return null;
    return { createdAt, id: parsedId };
  } catch {
    return null;
  }
}
