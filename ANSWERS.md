# Appendix B answers

Reproduce all values with `npm --prefix backend run compute-answers`. This command calls the same pure integer-poisha pricing and refund engine as the API, applies the Appendix B input records, exhaustively checks the 12-seat row patterns, and computes the webhook HMAC.

## Q1 — Payable per booking

| Booking | Payable (BDT) |
|---|---:|
| B1 | 7,508 |
| B2 | 7,808 |
| B3 | 3,623 |
| B4 | 4,117 |
| B5 | 7,910 |
| B6 | 20,444 |
| **Total** | **51,410** |

## Q2 — Business-day revenue (Asia/Dhaka)

| Dhaka business day | Revenue (BDT) |
|---|---:|
| 2026-12-30 | 7,508 |
| 2026-12-31 | 11,431 |
| 2027-01-01 | 4,117 |
| 2027-01-10 | 28,354 |

Grouping by UTC date would misplace B2 (UTC Dec 30 → Dhaka Dec 31), B4 (UTC Dec 31 → Dhaka Jan 1), and B5 (UTC Jan 9 → Dhaka Jan 10).

## Q3 — B5 rounding

At `2027-01-09T18:00:00Z`, the hold time is exactly Jan 10 at 00:00 in Dhaka. Gross is 8,025.00 BDT and there is no early-bird discount. The group discount is 8% × 8,025.00 = 642.00 BDT; STAGE15 is expired at the hold instant, so it is not a candidate. The discounted base is 7,383.00 BDT; 2.5% is 184.575 BDT, half-up to 184.58, then capped at the 150.00 BDT booking maximum. VAT is 5% × (7,383.00 + 150.00) = 376.65 BDT. The sum is 7,909.65 BDT, rounded half-up to a payable of **7,910 BDT**.

## Q4 — B2 partial cancellation

At `2027-01-12T13:00:01Z` it is 19:00:01 in Dhaka, 71:59:59 before the event, so the 50% refund tier applies. B2's net price for each of C-3 and C-4 is 1,821.60 BDT; each refund is 910.80 BDT, for **1,821.60 BDT total**.

## Q5 — Occupancy after Q4

| Section | Seats sold | Capacity | Occupancy |
|---|---:|---:|---:|
| VIP | 8 | 20 | 40.00% |
| GOLD | 5 | 48 | 10.42% |
| SILVER | 7 | 90 | 7.78% |

## Q6 — 12-seat row, plain lonely-seat rule

The fewest sold seats before no single seat is bookable is **4**. One terminal arrangement is seats **1, 4, 7, and 10** sold; trying any of the remaining seats would newly isolate a free neighbor. `compute_answers` enumerates every possible pattern with 0, 1, 2, or 3 sold seats (299 patterns total) and confirms that each has at least one legal next single-seat booking, so fewer than four cannot be terminal.

## Q7 — Appendix C second signature

For timestamp `1798700300` and the exact one-line body shown in Appendix C:

```text
122db64ebf4ce33508c07469890222bfa31bc97269f8592d17cc77e9f5589b88
```
