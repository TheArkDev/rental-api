// Optional test helper: run the suite as if "now" were N days in the future (SHIFT_DAYS env var), e.g.
//   SHIFT_DAYS=27 NODE_OPTIONS=--import=./shift.mjs tsx e2e.test.ts   (from the temp dir that run.sh builds)
// Used to prove billing/proration/late-fee logic on every day of the month.
// Caveat: it shifts JS Date only, not SQLite's strftime('now'), so the two M-Pesa STK timing checks
// ('second STK within a minute is throttled', 'STK pending right after push') are expected to fail when SHIFT_DAYS != 0.
const off = Number(process.env.SHIFT_DAYS || 0) * 86400000;
const RealDate = Date;
class ShiftDate extends RealDate {
  constructor(...a) { if (a.length === 0) super(RealDate.now() + off); else super(...a); }
  static now() { return RealDate.now() + off; }
}
globalThis.Date = ShiftDate;
