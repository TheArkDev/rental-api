// Pure billing rules: no database, no network. Everything here is unit-tested.
import { addDays, daysInMonth, diffDays } from './dates';
import { ceilKes } from './money';

const pad = (n: number) => String(n).padStart(2, '0');
const ymd = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;
const nextYm = (y: number, m: number) => (m === 12 ? { y: y + 1, m: 1 } : { y, m: m + 1 });

export type BillingPeriod = {
  periodStart: string;
  periodEnd: string;
  dueDate: string;
  days: number;
  /** share of a full month this period covers (1 = full month, <1 = prorated stub) */
  factor: number;
};

/**
 * Monthly rent periods for a lease, anchored on the lease's payment day.
 *
 *  - Rent is due in advance, on the first day of each period.
 *  - If the lease starts off-anchor (e.g. starts the 20th, payment day is the 1st) the first period is a
 *    prorated stub that runs to the day before the first anchor, and it is due on the lease start date.
 *  - The last period is truncated (and prorated) at the lease end date.
 *
 * Only periods that start after `after` and no later than `through` are returned (at most `max`).
 */
export function billingPeriods(
  lease: { startDate: string; endDate: string; paymentDay: number },
  opts: { after: string | null; through: string; max?: number },
): BillingPeriod[] {
  const out: BillingPeriod[] = [];
  const max = opts.max ?? 12;
  const pd = lease.paymentDay;

  let y = Number(lease.startDate.slice(0, 4));
  let m = Number(lease.startDate.slice(5, 7));
  if (Number(lease.startDate.slice(8, 10)) > pd) ({ y, m } = nextYm(y, m)); // first anchor on/after start

  let cursor = lease.startDate;
  for (let guard = 0; guard < 600 && out.length < max; guard++) {
    if (cursor > lease.endDate || cursor > opts.through) break;
    const anchor = ymd(y, m, pd);
    let naturalEnd: string;
    if (cursor < anchor) {
      naturalEnd = addDays(anchor, -1); // stub: stay on the same anchor
    } else {
      const n = nextYm(y, m);
      naturalEnd = addDays(ymd(n.y, n.m, pd), -1);
      ({ y, m } = n);
    }
    const periodEnd = naturalEnd < lease.endDate ? naturalEnd : lease.endDate;
    const days = diffDays(periodEnd, cursor) + 1;
    const factor = Math.min(1, days / daysInMonth(Number(cursor.slice(0, 4)), Number(cursor.slice(5, 7))));
    if (opts.after === null || cursor > opts.after) {
      out.push({ periodStart: cursor, periodEnd, dueDate: cursor, days, factor });
    }
    cursor = addDays(naturalEnd, 1);
  }
  return out;
}

/** Amount for a (possibly prorated) period, rounded UP to a whole shilling. */
export const periodAmount = (rentCents: number, factor: number): number => ceilKes(rentCents * factor);

export type LateFeeRule = {
  grace_days: number;
  fee_type: 'flat' | 'percent';
  fee_value: number; // cents when flat, basis points when percent
  max_fee: number | null;
};

export function computeLateFee(rule: LateFeeRule, rentCents: number): number {
  const raw = rule.fee_type === 'flat' ? rule.fee_value : Math.floor((rentCents * rule.fee_value) / 10_000);
  const capped = rule.max_fee != null ? Math.min(raw, rule.max_fee) : raw;
  return Math.max(0, ceilKes(capped));
}

/** A late fee is charged once `today` is past due date + grace days. */
export const lateFeeApplies = (rule: LateFeeRule, dueDate: string, today: string): boolean =>
  today > addDays(dueDate, rule.grace_days);

export type InvoiceStatus = 'draft' | 'pending' | 'partial' | 'paid' | 'overdue' | 'cancelled';

/** The status an invoice should have right now. Stored status can lag by up to a day (cron), this never does. */
export function effectiveStatus(
  i: { status: string; total_amount: number; amount_paid: number; due_date: string },
  today: string,
): InvoiceStatus {
  if (i.status === 'cancelled' || i.status === 'draft') return i.status;
  if (i.amount_paid >= i.total_amount) return 'paid';
  if (i.due_date < today) return 'overdue';
  return i.amount_paid > 0 ? 'partial' : 'pending';
}

// No 0/O/1/I/L so numbers read out over the phone are unambiguous.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export function randomCode(len: number, rnd: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n))): string {
  const bytes = rnd(len);
  let s = '';
  for (let i = 0; i < len; i++) s += ALPHABET[bytes[i]! % ALPHABET.length];
  return s;
}

export const newInvoiceNumber = (date: string) => `INV-${date.slice(0, 7).replace('-', '')}-${randomCode(5)}`;
export const newReceiptNumber = (date: string) => `RCP-${date.replace(/-/g, '')}-${randomCode(5)}`;
export const newTrackingNumber = (date: string) => `MR-${date.slice(2).replace(/-/g, '')}-${randomCode(4)}`;
