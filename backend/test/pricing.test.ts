import assert from "node:assert/strict";
import { test } from "node:test";
import { lonelyViolations, signatureFor } from "../src/domain";
import { serverNow, setClockForTests } from "../src/clock";
import { PricePromotion, PriceSeat, priceBooking, refundForSeat } from "../src/pricing";

const promotions: PricePromotion[] = [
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

const priceSeat = (label: string, rowOrder: number, number: number, sectionCode: string, pricePoisha: number): PriceSeat =>
  ({ label, rowOrder, number, sectionCode, pricePoisha });

test("server clock is injectable and returns defensive Date copies", () => {
  const fixed = new Date("2026-12-31T17:59:59Z");
  setClockForTests(fixed);
  const observed = serverNow();
  observed.setUTCFullYear(2000);
  assert.equal(serverNow().toISOString(), "2026-12-31T17:59:59.000Z");
  setClockForTests(null);
});

test("integer-poisha pricing preserves Appendix B totals and allocation", () => {
  const seats = [
    priceSeat("C-1", 2, 1, "GOLD", 225000),
    priceSeat("C-2", 2, 2, "GOLD", 225000),
    priceSeat("G-1", 5, 1, "SILVER", 127500),
    priceSeat("G-2", 5, 2, "SILVER", 127500),
    priceSeat("G-3", 5, 3, "SILVER", 127500),
  ];
  const result = priceBooking(seats, promotions, "STAGE15", new Date("2026-12-31T17:59:59Z"));
  assert.deepEqual(
    [result.grossPoisha, result.earlyBirdPoisha, result.subtotalPoisha, result.discountPoisha, result.serviceFeePoisha, result.vatPoisha, result.payableBdt],
    [832500, 99900, 732600, 60000, 15000, 34380, 7220],
  );
  assert.deepEqual(Object.fromEntries(result.netPrices), {
    "C-1": 181783, "C-2": 181784, "G-1": 103011, "G-2": 103011, "G-3": 103011,
  });
  const b5 = priceBooking(
    ["D-5", "D-6", "D-7", "H-8"].map((label, index) =>
      priceSeat(label, index, Number(label.split("-")[1]), label[0] === "D" ? "GOLD" : "SILVER", label[0] === "D" ? 225000 : 127500)),
    promotions,
    "STAGE15",
    new Date("2027-01-09T18:00:00Z"),
  );
  assert.equal(b5.payableBdt, 7910);
});

test("TC08-TC11 exact payable amounts and TC12 net allocation", () => {
  const prices: Record<string, number> = { VIP: 350000, GOLD: 225000, SILVER: 127500 };
  const rowOrder: Record<string, number> = Object.fromEntries([... "ABCDEFGHJKLM"].map((letter, index) => [letter, index]));
  const price = (label: string, sectionCode: string): PriceSeat => ({
    label,
    rowOrder: rowOrder[label.split("-")[0]],
    number: Number(label.split("-")[1]),
    sectionCode,
    pricePoisha: prices[sectionCode],
  });
  const scenarios = [
    {
      seats: ["C-1", "C-2", "G-1", "G-2", "G-3"].map((seat) => price(seat, seat.startsWith("C") ? "GOLD" : "SILVER")),
      at: new Date("2026-12-31T17:59:59Z"),
      coupon: "STAGE15",
      payable: 7220,
      net: [181783, 181784, 103011, 103011, 103011],
    },
    {
      seats: ["C-1", "C-2", "G-1", "G-2", "G-3"].map((seat) => price(seat, seat.startsWith("C") ? "GOLD" : "SILVER")),
      at: new Date("2026-12-31T18:00:00Z"),
      coupon: "STAGE15",
      payable: 8199,
    },
    {
      seats: ["A-1", "A-2", "A-3", "A-4", "A-5", "A-6"].map((seat) => price(seat, "VIP")),
      at: new Date("2026-12-31T18:00:00Z"),
      coupon: "STAGE15",
      payable: 20444,
    },
    {
      seats: ["H-1", "H-2", "H-3", "H-4"].map((seat) => price(seat, "SILVER")),
      at: new Date("2026-12-31T17:59:59Z"),
      coupon: "STAGE15",
      payable: 4444,
    },
  ];
  const results = scenarios.map((scenario) =>
    priceBooking(scenario.seats, promotions, scenario.coupon, scenario.at),
  );
  assert.deepEqual(results.map((result) => result.payableBdt), scenarios.map((scenario) => scenario.payable));
  assert.deepEqual(results[0].netPrices.map(([, amount]) => amount), scenarios[0].net);
  assert.equal(results[0].netPrices.reduce((sum, [, amount]) => sum + amount, 0), 672600);
  assert.deepEqual(
    [results[3].subtotalPoisha, results[3].discountPoisha, results[3].serviceFeePoisha, results[3].vatPoisha],
    [448800, 35904, 10322, 21161],
  );
});

test("refund thresholds use half-up poisha rounding", () => {
  const start = new Date("2027-01-15T13:00:00Z");
  assert.equal(refundForSeat(181783, start, new Date("2027-01-12T13:00:00Z")), 163605);
  assert.equal(refundForSeat(181783, start, new Date("2027-01-12T13:00:01Z")), 90892);
  assert.equal(refundForSeat(103011, start, new Date("2027-01-12T13:00:01Z")), 51506);
  assert.equal(163605 + 92710, 256315);
  assert.equal(90892 + 51506, 142398);
});

test("no-lonely rule and D2 final adjacent pair match the assignment", async () => {
  const { lonelyViolations } = await import("../src/domain");
  const row = { id: 1, label: "D", seat_count: 12, sort_order: 0 };
  assert.deepEqual(lonelyViolations([row], [{ rowId: 1, number: 6 }, { rowId: 1, number: 7 }], [1, 2, 3, 4].map((number) => ({ rowId: 1, number }))).map((v) => v.seats[0]), ["D-5"]);
  assert.deepEqual(lonelyViolations([row], [2, 3, 5].map((number) => ({ rowId: 1, number })), []).map((v) => v.seats[0]), ["D-1", "D-4"]);
  assert.deepEqual(lonelyViolations([row], [{ rowId: 1, number: 2 }], [1, 3].map((number) => ({ rowId: 1, number }))), []);
  assert.deepEqual(lonelyViolations([row], [{ rowId: 1, number: 11 }], Array.from({ length: 10 }, (_, i) => ({ rowId: 1, number: i + 1 }))), []);
  assert.deepEqual(lonelyViolations([row], [{ rowId: 1, number: 5 }, { rowId: 1, number: 6 }], []), []);
});

test("webhook HMAC uses timestamp dot raw body", () => {
  const body = Buffer.from('{"event_id":"evt_1002","type":"payment.failed","payment_ref":"PAY-1002","amount":4060}');
  assert.equal(
    signatureFor("1798700300", body),
    "122db64ebf4ce33508c07469890222bfa31bc97269f8592d17cc77e9f5589b88",
  );
});
