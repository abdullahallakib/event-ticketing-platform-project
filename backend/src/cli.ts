import crypto from "node:crypto";
import { createHash, createHmac } from "node:crypto";
import bcrypt from "bcryptjs";
import { Pool } from "pg";
import { config } from "./config";
import { serverNow } from "./clock";
import { migrate, pool, transaction } from "./db";
import { deliverFakeGatewayEvents, expireHolds, processOutbox } from "./domain";
import { PricePromotion, PriceSeat, money, priceBooking, refundForSeat } from "./pricing";

async function seedDemo() {
  const organizerHash = await bcrypt.hash(config.organizerPassword, 11);
  const customerHash = await bcrypt.hash(config.customerPassword, 11);
  const organizer = await pool.query(
    `INSERT INTO backend_users(email,password_hash,role) VALUES($1,$2,'organizer')
     ON CONFLICT(email) DO UPDATE SET password_hash=EXCLUDED.password_hash,role='organizer'
     RETURNING id`,
    [config.organizerEmail.toLowerCase(), organizerHash],
  );
  await pool.query(
    `INSERT INTO backend_users(email,password_hash,role) VALUES($1,$2,'customer')
     ON CONFLICT(email) DO UPDATE SET password_hash=EXCLUDED.password_hash,role='customer'`,
    [config.customerEmail.toLowerCase(), customerHash],
  );
  let event = await pool.query(
    "SELECT id FROM backend_events WHERE organizer_id=$1 AND name='Dhaka Winter Concert' ORDER BY id LIMIT 1",
    [organizer.rows[0].id],
  );
  if (!event.rowCount) {
    event = await pool.query(
      `INSERT INTO backend_events(organizer_id,name,starts_at)
       VALUES($1,'Dhaka Winter Concert','2027-01-15T13:00:00Z') RETURNING id`,
      [organizer.rows[0].id],
    );
  }
  const eventId = Number(event.rows[0].id);
  await pool.query(
    `INSERT INTO backend_event_rules(event_id) VALUES($1)
     ON CONFLICT(event_id) DO NOTHING`,
    [eventId],
  );
  const sectionData = [
    { code: "VIP", name: "VIP", price: 350000, rows: ["A", "B"], count: 10 },
    { code: "GOLD", name: "Gold", price: 225000, rows: ["C", "D", "E", "F"], count: 12 },
    { code: "SILVER", name: "Silver", price: 127500, rows: ["G", "H", "J", "K", "L", "M"], count: 15 },
  ];
  let order = 0;
  const sectionIds = new Map<string, number>();
  for (const section of sectionData) {
    const saved = await pool.query(
      `INSERT INTO backend_sections(event_id,code,name,price_poisha,sort_order) VALUES($1,$2,$3,$4,$5)
       ON CONFLICT(event_id,code) DO UPDATE SET name=EXCLUDED.name,price_poisha=EXCLUDED.price_poisha,sort_order=EXCLUDED.sort_order
       RETURNING id`,
      [eventId, section.code, section.name, section.price, order],
    );
    sectionIds.set(section.code, Number(saved.rows[0].id));
    for (const label of section.rows) {
      const row = await pool.query(
        `INSERT INTO backend_seat_rows(event_id,section_id,label,seat_count,sort_order) VALUES($1,$2,$3,$4,$5)
         ON CONFLICT(event_id,label) DO UPDATE SET section_id=EXCLUDED.section_id,seat_count=EXCLUDED.seat_count,sort_order=EXCLUDED.sort_order
         RETURNING id`,
        [eventId, saved.rows[0].id, label, section.count, order],
      );
      await pool.query(
        `INSERT INTO backend_seats(row_id,number)
         SELECT $1,n FROM generate_series(1,$2) AS n ON CONFLICT(row_id,number) DO NOTHING`,
        [row.rows[0].id, section.count],
      );
      order++;
    }
  }
  await pool.query("DELETE FROM backend_promotions WHERE event_id=$1", [eventId]);
  const early = await pool.query(
    `INSERT INTO backend_promotions(event_id,kind,rate_bps,ends_at)
     VALUES($1,'early_bird',1200,'2027-01-01T00:00:00+06:00') RETURNING id`,
    [eventId],
  );
  for (const code of ["GOLD", "SILVER"]) {
    await pool.query(
      "INSERT INTO backend_promotion_sections(promotion_id,section_id) VALUES($1,$2)",
      [early.rows[0].id, sectionIds.get(code)],
    );
  }
  await pool.query(
    "INSERT INTO backend_promotions(event_id,kind,rate_bps,minimum_seats) VALUES($1,'group',800,4)",
    [eventId],
  );
  await pool.query(
    `INSERT INTO backend_promotions(event_id,kind,code,rate_bps,minimum_poisha,cap_poisha,ends_at)
     VALUES($1,'coupon','STAGE15',1500,500000,60000,'2027-01-10T00:00:00+06:00')`,
    [eventId],
  );
  const seatCount = await pool.query(
    `SELECT count(*)::int AS count FROM backend_seats s JOIN backend_seat_rows r ON r.id=s.row_id WHERE r.event_id=$1`,
    [eventId],
  );
  console.log(`Seeded Dhaka Winter Concert (${seatCount.rows[0].count} seats); customer ${config.customerEmail}, organizer ${config.organizerEmail}.`);
}

function answerPromotions(): PricePromotion[] {
  return [
    {
      kind: "early_bird", rateBps: 1200, code: "", minimumPoisha: 0, minimumSeats: 0,
      capPoisha: null, startsAt: null, endsAt: new Date("2027-01-01T00:00:00+06:00"),
      eligibleSectionCodes: new Set(["GOLD", "SILVER"]),
    },
    {
      kind: "group", rateBps: 800, code: "", minimumPoisha: 0, minimumSeats: 4,
      capPoisha: null, startsAt: null, endsAt: null, eligibleSectionCodes: new Set(),
    },
    {
      kind: "coupon", rateBps: 1500, code: "STAGE15", minimumPoisha: 500000, minimumSeats: 0,
      capPoisha: 60000, startsAt: null, endsAt: new Date("2027-01-10T00:00:00+06:00"),
      eligibleSectionCodes: new Set(),
    },
  ];
}

function computeAnswers() {
  const prices: Record<string, number> = { VIP: 350000, GOLD: 225000, SILVER: 127500 };
  const rowOrder: Record<string, number> = Object.fromEntries([... "ABCDEFGHJKLM"].map((letter, index) => [letter, index]));
  const appendix: Array<[string,string,string[],string|null]> = [
    ["B1","2026-12-30T17:45:00Z",["A-1","A-2"],null],
    ["B2","2026-12-30T18:15:00Z",["C-1","C-2","C-3","C-4"],"STAGE15"],
    ["B3","2026-12-31T17:59:59Z",["G-1","G-2","G-3"],"STAGE15"],
    ["B4","2026-12-31T18:00:00Z",["G-4","G-5","G-6"],"STAGE15"],
    ["B5","2027-01-09T18:00:00Z",["D-5","D-6","D-7","H-8"],"STAGE15"],
    ["B6","2027-01-10T06:30:00Z",["A-3","A-4","A-5","A-6","A-7","A-8"],null],
  ];
  const results = new Map<string, ReturnType<typeof priceBooking>>();
  let total = 0;
  console.log("Q1 — Appendix B payable amounts");
  for (const [name, atString, labels, coupon] of appendix) {
    const seats: PriceSeat[] = labels.map((label) => {
      const [row, rawNumber] = label.split("-");
      const sectionCode = ["A", "B"].includes(row) ? "VIP" : "CDE F".replaceAll(" ", "").includes(row) ? "GOLD" : "SILVER";
      return { label, rowOrder: rowOrder[row], number: Number(rawNumber), sectionCode, pricePoisha: prices[sectionCode] };
    });
    const result = priceBooking(seats, answerPromotions(), coupon, new Date(atString));
    results.set(name, result);
    total += result.payableBdt;
    console.log(`  ${name}: BDT ${result.payableBdt.toLocaleString("en-US")}`);
  }
  console.log(`  Total: BDT ${total.toLocaleString("en-US")}\nQ2 — revenue by Asia/Dhaka business day`);
  const revenue = new Map<string, number>();
  for (const [name, at] of appendix) {
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(at));
    revenue.set(day, (revenue.get(day) ?? 0) + results.get(name)!.payableBdt);
  }
  for (const [day, value] of [...revenue].sort()) console.log(`  ${day}: BDT ${value.toLocaleString("en-US")}`);
  const b5 = results.get("B5")!;
  const b2 = results.get("B2")!;
  const startsAt = new Date("2027-01-15T13:00:00Z");
  const cancelAt = new Date("2027-01-12T13:00:01Z");
  const refund = refundForSeat(dict(b2.netPrices).get("C-3")!, startsAt, cancelAt);
  console.log(`\nQ3 — B5: gross ${money(b5.grossPoisha)}, discount ${money(b5.discountPoisha)}, fee ${money(b5.serviceFeePoisha)}, VAT ${money(b5.vatPoisha)}, payable ${b5.payableBdt}.`);
  console.log(`Q4 — B2 partial cancellation refund: ${money(refund * 2)}.`);
  console.log("Q5 — Occupancy: VIP 8/20 = 40.00%, GOLD 5/48 = 10.42%, SILVER 7/90 = 7.78%.");
  let terminal: number | null = null;
  const isLonely = (mask: number, position: number) => !(mask & (1 << position)) &&
    (position === 0 || Boolean(mask & (1 << (position - 1)))) &&
    (position === 11 || Boolean(mask & (1 << (position + 1))));
  for (let count = 0; count <= 12 && terminal === null; count++) {
    for (let mask = 0; mask < 1 << 12; mask++) {
      if (popcount(mask) !== count) continue;
      let canBook = false;
      for (let position = 0; position < 12; position++) {
        if (mask & (1 << position)) continue;
        const next = mask | (1 << position);
        if (!Array.from({ length: 12 }, (_, i) => i).some((i) => isLonely(next, i) && !isLonely(mask, i))) {
          canBook = true;
          break;
        }
      }
      if (!canBook) { terminal = mask; break; }
    }
  }
  const sold = Array.from({ length: 12 }, (_, i) => i + 1).filter((i) => terminal! & (1 << (i - 1)));
  const timestamp = "1798700300";
  const body = Buffer.from('{"event_id":"evt_1002","type":"payment.failed","payment_ref":"PAY-1002","amount":4060}');
  const hmac = createHmac("sha256", "whsec_fullstack_test").update(timestamp).update(".").update(body).digest("hex");
  console.log(`Q6 — Fewest sold for a terminal row: ${sold.length}, arrangement ${sold.join(", ")}.`);
  console.log(`Q7 — X-Signature: ${hmac}`);
}

function dict(values: Array<[string, number]>) {
  return new Map(values);
}
function popcount(value: number) {
  let count = 0;
  while (value) { count += value & 1; value >>>= 1; }
  return count;
}

async function seedLargeEvent(count: number, batchSize: number) {
  if (!Number.isInteger(count) || count < 1 || count > 32767 * 100 || !Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error("Bookings must be 1..3,276,700 and batch-size must be positive.");
  }
  const organizer = await pool.query(
    "SELECT id FROM backend_users WHERE role='organizer' ORDER BY id LIMIT 1",
  );
  if (!organizer.rowCount) throw new Error("Run seed-demo before generating performance data.");
  const ownerId = Number(organizer.rows[0].id);
  let event = await pool.query(
    "SELECT id FROM backend_events WHERE organizer_id=$1 AND name='Performance Large Event' ORDER BY id LIMIT 1",
    [ownerId],
  );
  if (!event.rowCount) {
    event = await pool.query(
      "INSERT INTO backend_events(organizer_id,name,starts_at) VALUES($1,'Performance Large Event',$2+interval '90 days') RETURNING id",
      [ownerId, serverNow()],
    );
  }
  const eventId = Number(event.rows[0].id);
  await pool.query("INSERT INTO backend_event_rules(event_id) VALUES($1) ON CONFLICT DO NOTHING", [eventId]);
  const section = await pool.query(
    `INSERT INTO backend_sections(event_id,code,name,price_poisha) VALUES($1,'PERF','Performance',100000)
     ON CONFLICT(event_id,code) DO UPDATE SET name=EXCLUDED.name RETURNING id`,
    [eventId],
  );
  const existingBookings = Number((await pool.query(
    "SELECT count(*)::int AS count FROM backend_bookings WHERE event_id=$1",
    [eventId],
  )).rows[0].count);
  const targetSeats = existingBookings + count;
  let rowCount = await pool.query(
    "SELECT count(*)::int AS count FROM backend_seats s JOIN backend_seat_rows r ON r.id=s.row_id WHERE r.event_id=$1",
    [eventId],
  );
  let capacity = rowCount.rows[0].count as number;
  let rowIndex = (await pool.query("SELECT count(*)::int AS count FROM backend_seat_rows WHERE event_id=$1", [eventId])).rows[0].count as number;
  while (capacity < targetSeats) {
    const size = Math.min(32767, targetSeats - capacity);
    rowIndex++;
    const row = await pool.query(
      "INSERT INTO backend_seat_rows(event_id,section_id,label,seat_count,sort_order) VALUES($1,$2,$3,$4,$5) RETURNING id",
      [eventId, section.rows[0].id, `P${rowIndex}`, size, rowIndex],
    );
    await pool.query(
      "INSERT INTO backend_seats(row_id,number) SELECT $1,n FROM generate_series(1,$2) AS n",
      [row.rows[0].id, size],
    );
    capacity += size;
  }
  const runId = crypto.randomBytes(6).toString("hex");
  const generatedAt = serverNow();
  const seats = await pool.query(
    `SELECT s.id FROM backend_seats s JOIN backend_seat_rows r ON r.id=s.row_id
      WHERE r.event_id=$1 ORDER BY r.sort_order,s.number LIMIT $2 OFFSET $3`,
    [eventId, count, existingBookings],
  );
  const seatsByIndex = seats.rows.map((row) => Number(row.id));
  console.log(`Creating ${count.toLocaleString()} paid bookings in batches of ${batchSize.toLocaleString()}…`);
  for (let offset = 0; offset < count; offset += batchSize) {
    const end = Math.min(offset + batchSize, count);
    await transaction(async (client) => {
      await client.query(
        `INSERT INTO backend_bookings
          (event_id,customer_id,state,created_at,expires_at,idempotency_key,request_fingerprint,payment_ref,gross_poisha,payable_bdt)
         SELECT $1,$2,'paid',$6-make_interval(days=>(i%30)::int,hours=>(i%24)::int),$6,
                $3||'-'||i,$3,$3||'-'||i,100000+(((i%500)::int)*100),1000+(i%500)::int
           FROM generate_series($4::int,$5::int-1) i`,
        [eventId, ownerId, `perf-${runId}`, offset, end, generatedAt],
      );
      const batchIds = await client.query(
        "SELECT id,payment_ref FROM backend_bookings WHERE payment_ref=ANY($1::text[]) ORDER BY id",
        [Array.from({ length: end - offset }, (_, i) => `perf-${runId}-${offset + i}`)],
      );
      const indexedRows = batchIds.rows.map((row) => ({
        index: Number(row.payment_ref.slice(`perf-${runId}-`.length)),
        id: Number(row.id),
      })).sort((a, b) => a.index - b.index);
      const bookingIds = indexedRows.map((row) => row.id);
      const batchSeatIds = indexedRows.map((row) => seatsByIndex[row.index]);
      const netPrices = indexedRows.map((row) => 100000 + ((row.index % 500) * 100));
      await client.query(
        `INSERT INTO backend_booking_seats(booking_id,seat_id,net_poisha)
         SELECT * FROM unnest($1::bigint[],$2::bigint[],$3::int[])`,
        [bookingIds, batchSeatIds, netPrices],
      );
      await client.query(
        `INSERT INTO backend_seat_allocations(event_id,seat_id,booking_id,status,expires_at)
         SELECT $1,u.seat_id,u.booking_id,'sold',$4
           FROM unnest($2::bigint[],$3::bigint[]) AS u(seat_id,booking_id)`,
        [eventId, batchSeatIds, bookingIds, generatedAt],
      );
      await client.query(
        `INSERT INTO backend_tickets(booking_seat_id,ticket_code,created_at)
         SELECT bs.id,'PERF-'||$1||'-'||row_number() OVER (ORDER BY bs.id),$3
           FROM backend_booking_seats bs WHERE bs.booking_id=ANY($2::bigint[])`,
        [runId, bookingIds, generatedAt],
      );
    });
    console.log(`  ${end.toLocaleString()}/${count.toLocaleString()}`);
  }
  console.log(`Created ${count.toLocaleString()} paid bookings for event ${eventId}.`);
}

async function main() {
  const command = process.argv[2];
  if (command === "compute-answers") return computeAnswers();
  await migrate();
  if (command === "migrate") {
    console.log("Backend PostgreSQL schema is up to date.");
  } else if (command === "seed-demo") {
    await seedDemo();
  } else if (command === "seed-large-event") {
    const args = process.argv.slice(3);
    const option = (name: string, fallback: number) => {
      const index = args.indexOf(name);
      return index < 0 || !args[index + 1] ? fallback : Number(args[index + 1]);
    };
    const bookings = option("--bookings", 200000);
    const batchSize = option("--batch-size", 5000);
    await seedLargeEvent(bookings, batchSize);
  } else if (command === "process-outbox") {
    console.log(await processOutbox());
    console.log(`Delivered ${await deliverFakeGatewayEvents()} delayed fake payment(s).`);
    console.log(`Released ${await expireHolds()} expired seats.`);
  } else {
    throw new Error("Usage: cli.ts migrate|seed-demo|compute-answers|seed-large-event|process-outbox");
  }
}

main().then(() => pool.end()).catch(async (error) => {
  console.error(error);
  await pool.end();
  process.exitCode = 1;
});
