export type PriceSeat = {
  label: string;
  rowOrder: number;
  number: number;
  sectionCode: string;
  pricePoisha: number;
};

export type PricePromotion = {
  kind: "early_bird" | "group" | "coupon";
  rateBps: number;
  code: string;
  minimumPoisha: number;
  minimumSeats: number;
  capPoisha: number | null;
  startsAt: Date | null;
  endsAt: Date | null;
  eligibleSectionCodes: Set<string>;
};

export type PriceResult = {
  grossPoisha: number;
  earlyBirdPoisha: number;
  subtotalPoisha: number;
  discountPoisha: number;
  discountCode: string;
  serviceFeePoisha: number;
  vatPoisha: number;
  payableBdt: number;
  netPrices: Array<[string, number]>;
};

export function roundBps(amount: number, rateBps: number): number {
  return Math.floor((amount * rateBps + 5000) / 10000);
}

export function priceBooking(
  seats: PriceSeat[],
  promotions: PricePromotion[],
  coupon: string | null,
  at: Date,
  rules = { feeRateBps: 250, feeMinPoisha: 4000, feeMaxPoisha: 15000, vatRateBps: 500 },
): PriceResult {
  const ordered = [...seats].sort((a, b) => a.rowOrder - b.rowOrder || a.number - b.number);
  const gross = ordered.reduce((total, seat) => total + seat.pricePoisha, 0);
  const earlyPerSeat = ordered.map(() => 0);
  for (const promotion of promotions) {
    if (
      promotion.kind !== "early_bird" ||
      (promotion.startsAt && at < promotion.startsAt) ||
      (promotion.endsAt && at >= promotion.endsAt)
    ) continue;
    ordered.forEach((seat, index) => {
      if (promotion.eligibleSectionCodes.has(seat.sectionCode)) {
        earlyPerSeat[index] += roundBps(seat.pricePoisha, promotion.rateBps);
      }
    });
  }
  const afterEarly = ordered.map((seat, i) => seat.pricePoisha - earlyPerSeat[i]);
  const early = earlyPerSeat.reduce((sum, value) => sum + value, 0);
  const subtotal = gross - early;
  const candidates: Array<[number, string]> = [];
  for (const promotion of promotions) {
    if (promotion.kind === "group" && ordered.length >= promotion.minimumSeats) {
      candidates.push([roundBps(subtotal, promotion.rateBps), "P2"]);
    } else if (
      promotion.kind === "coupon" &&
      coupon !== null &&
      coupon.toUpperCase() === promotion.code.toUpperCase() &&
      subtotal >= promotion.minimumPoisha &&
      (!promotion.startsAt || at >= promotion.startsAt) &&
      (!promotion.endsAt || at < promotion.endsAt)
    ) {
      const amount = roundBps(subtotal, promotion.rateBps);
      candidates.push([promotion.capPoisha === null ? amount : Math.min(amount, promotion.capPoisha), promotion.code.toUpperCase()]);
    }
  }
  candidates.sort((a, b) => b[0] - a[0] || Number(b[1] === "P2") - Number(a[1] === "P2"));
  const [discount, discountCode] = candidates[0] ?? [0, ""];
  const fee = Math.min(
    rules.feeMaxPoisha,
    Math.max(rules.feeMinPoisha, roundBps(subtotal - discount, rules.feeRateBps)),
  );
  const vat = roundBps(subtotal - discount + fee, rules.vatRateBps);
  const payableBdt = Math.floor((subtotal - discount + fee + vat + 50) / 100);
  const baseWeight = afterEarly.reduce((sum, value) => sum + value, 0);
  const shares = afterEarly.map((weight) => (baseWeight ? Math.floor((discount * weight) / baseWeight) : 0));
  const remainders = afterEarly.map((weight) => (baseWeight ? (discount * weight) % baseWeight : 0));
  let left = discount - shares.reduce((sum, value) => sum + value, 0);
  const priority = ordered.map((_, index) => index).sort(
    (a, b) => remainders[b] - remainders[a] || a - b,
  );
  for (const index of priority.slice(0, left)) shares[index]++;
  const netPrices = ordered.map((seat, index) => [seat.label, afterEarly[index] - shares[index]] as [string, number]);
  if (netPrices.reduce((sum, [, value]) => sum + value, 0) !== subtotal - discount) {
    throw new Error("Seat net prices do not equal discounted subtotal.");
  }
  return {
    grossPoisha: gross,
    earlyBirdPoisha: early,
    subtotalPoisha: subtotal,
    discountPoisha: discount,
    discountCode,
    serviceFeePoisha: fee,
    vatPoisha: vat,
    payableBdt,
    netPrices,
  };
}

export function refundForSeat(netPoisha: number, eventStartsAt: Date, at: Date): number {
  const remainingMs = eventStartsAt.getTime() - at.getTime();
  const rateBps = remainingMs >= 72 * 60 * 60 * 1000 ? 9000 : remainingMs >= 24 * 60 * 60 * 1000 ? 5000 : 0;
  return roundBps(netPoisha, rateBps);
}

export function money(poisha: number): string {
  return `${Math.floor(poisha / 100)}.${String(poisha % 100).padStart(2, "0")}`;
}
