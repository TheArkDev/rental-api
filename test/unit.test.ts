import { billingPeriods, computeLateFee, lateFeeApplies, effectiveStatus, periodAmount, randomCode } from './src/lib/billing';
import { addDays, addMonthsYm, today, diffDays } from './src/lib/dates';
import { parseStkCallback } from './src/lib/mpesa';
import { normalizeKePhone } from './src/lib/phone';
import { buildSet, isUniqueOn } from './src/lib/sql';
import { kes, toKes } from './src/lib/money';
import { makeD1 } from './cf';

let fails = 0, n = 0;
const eq = (a: unknown, b: unknown, m: string) => { n++; if (JSON.stringify(a) !== JSON.stringify(b)) { fails++; console.log(`FAIL ${m}\n   got ${JSON.stringify(a)}\n  want ${JSON.stringify(b)}`); } };

// ---- periods ----
let p = billingPeriods({ startDate: '2026-01-01', endDate: '2026-12-31', paymentDay: 1 }, { after: null, through: '2026-03-10' });
eq(p.map((x) => [x.periodStart, x.periodEnd, x.factor]), [['2026-01-01', '2026-01-31', 1], ['2026-02-01', '2026-02-28', 1], ['2026-03-01', '2026-03-31', 1]], 'D=1 full months');

p = billingPeriods({ startDate: '2026-01-20', endDate: '2026-12-31', paymentDay: 1 }, { after: null, through: '2026-02-05' });
eq(p.map((x) => [x.periodStart, x.periodEnd, x.days]), [['2026-01-20', '2026-01-31', 12], ['2026-02-01', '2026-02-28', 28]], 'stub then anchor');
eq(periodAmount(3100000, p[0]!.factor), Math.round(3100000 * 12 / 31), 'stub proration amount');

p = billingPeriods({ startDate: '2026-01-10', endDate: '2026-12-31', paymentDay: 25 }, { after: null, through: '2026-02-26' });
eq(p.map((x) => [x.periodStart, x.periodEnd]), [['2026-01-10', '2026-01-24'], ['2026-01-25', '2026-02-24'], ['2026-02-25', '2026-03-24']], 'start before payment day');
eq(p[1]!.factor, 1, 'regular period across months is a full month (31/31)');
eq(p[2]!.factor, 1, 'Feb 25 -> Mar 24 is 28 days = days in Feb');

p = billingPeriods({ startDate: '2026-01-01', endDate: '2026-02-14', paymentDay: 1 }, { after: null, through: '2026-12-31' });
eq(p.map((x) => [x.periodStart, x.periodEnd, +x.factor.toFixed(3)]), [['2026-01-01', '2026-01-31', 1], ['2026-02-01', '2026-02-14', 0.5]], 'last period truncated at lease end');

p = billingPeriods({ startDate: '2026-01-01', endDate: '2026-12-31', paymentDay: 1 }, { after: '2026-02-01', through: '2026-04-20' });
eq(p.map((x) => x.periodStart), ['2026-03-01', '2026-04-01'], '`after` skips existing periods');
eq(billingPeriods({ startDate: '2026-01-01', endDate: '2026-12-31', paymentDay: 1 }, { after: '2026-04-01', through: '2026-04-20' }), [], 'idempotent when caught up');
eq(billingPeriods({ startDate: '2026-01-01', endDate: '2030-12-31', paymentDay: 1 }, { after: null, through: '2030-12-31', max: 12 }).length, 12, 'max cap');
p = billingPeriods({ startDate: '2024-02-28', endDate: '2025-12-31', paymentDay: 28 }, { after: null, through: '2024-04-01' });
eq(p.map((x) => x.periodEnd), ['2024-03-27', '2024-04-27'].slice(0, p.length), 'leap year D=28');
eq(p[0]!.factor, 1, 'leap-year Feb 28 -> Mar 27 is 29 days = Feb length');

// ---- late fees ----
const flat = { grace_days: 5, fee_type: 'flat' as const, fee_value: 50000, max_fee: null };
const pct = { grace_days: 3, fee_type: 'percent' as const, fee_value: 500, max_fee: 100000 };
eq(computeLateFee(flat, 1500000), 50000, 'flat fee');
eq(computeLateFee(pct, 1500000), 75000, '5% of 15,000');
eq(computeLateFee(pct, 5000000), 100000, 'percent capped');
eq(lateFeeApplies(flat, '2026-01-01', '2026-01-06'), false, 'on last grace day: no fee');
eq(lateFeeApplies(flat, '2026-01-01', '2026-01-07'), true, 'after grace: fee');

// ---- status ----
const inv = (o: any) => ({ status: 'pending', total_amount: 100, amount_paid: 0, due_date: '2026-02-01', ...o });
eq(effectiveStatus(inv({}), '2026-01-31'), 'pending', 'pending');
eq(effectiveStatus(inv({ amount_paid: 40 }), '2026-01-31'), 'partial', 'partial');
eq(effectiveStatus(inv({ amount_paid: 40 }), '2026-02-02'), 'overdue', 'overdue even if partial');
eq(effectiveStatus(inv({ amount_paid: 100 }), '2026-03-01'), 'paid', 'paid');
eq(effectiveStatus(inv({ status: 'cancelled' }), '2026-03-01'), 'cancelled', 'cancelled sticks');

// ---- dates / misc ----
eq(today(new Date('2026-12-01T22:30:00Z')), '2026-12-02', 'Nairobi is UTC+3 (late evening UTC is next day)');
eq(addDays('2026-02-27', 3), '2026-03-02', 'addDays');
eq(addMonthsYm('2026-11', 3), '2027-02', 'addMonthsYm');
eq(addMonthsYm('2026-01', -2), '2025-11', 'addMonthsYm back');
eq(diffDays('2026-03-01', '2026-02-01'), 28, 'diffDays');
eq(normalizeKePhone('0712 345 678'), '254712345678', 'phone 07');
eq(normalizeKePhone('+254112345678'), '254112345678', 'phone 01 intl');
eq(normalizeKePhone('12345'), null, 'bad phone');
eq(randomCode(8).length, 8, 'code length');
eq(buildSet({ a: 1, b: undefined, c: null }), { sql: 'a = ?, c = ?', values: [1, null] }, 'buildSet');
eq(toKes(kes.parse(1500.5)), 1500.5, 'kes round trip');
let threw = false; try { buildSet({ 'a; DROP TABLE x': 1 }); } catch { threw = true; } eq(threw, true, 'buildSet rejects bad column');
eq(isUniqueOn(new Error('D1_ERROR: UNIQUE constraint failed: invoices.lease_id, invoices.period_start: SQLITE_CONSTRAINT'), 'period_start'), true, 'isUniqueOn');

// ---- M-Pesa callback ----
const cb = parseStkCallback({ Body: { stkCallback: { MerchantRequestID: 'm1', CheckoutRequestID: 'ws_CO_1', ResultCode: 0, ResultDesc: 'ok',
  CallbackMetadata: { Item: [{ Name: 'Amount', Value: 1500 }, { Name: 'MpesaReceiptNumber', Value: 'NLJ7RT61SV' }, { Name: 'TransactionDate', Value: 20261201103015 }, { Name: 'PhoneNumber', Value: 254712345678 }] } } } });
eq([cb?.amount, cb?.receipt, cb?.phone, cb?.transactionDate], [1500, 'NLJ7RT61SV', '254712345678', '2026-12-01T10:30:15+03:00'], 'parse success callback');
eq(parseStkCallback({ Body: { stkCallback: { CheckoutRequestID: 'x', ResultCode: 1032, ResultDesc: 'cancelled' } } })?.resultCode, 1032, 'parse cancelled');
eq(parseStkCallback({ nope: 1 }), null, 'reject junk');

// ---- migrations load & constraints ----
const db = makeD1('./migrations');
const tables = (await db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()).results.map((r: any) => r.name);
eq(['announcements', 'audit_logs', 'documents', 'invoices', 'late_fee_rules', 'maintenance_requests', 'messages', 'mpesa_transactions', 'notifications', 'payments', 'sessions'].every((t) => tables.includes(t)), true, 'migrations create all tables');

console.log(`${n - fails}/${n} unit checks passed`);
process.exitCode = fails ? 1 : 0;

// ---- phase 5: rounding up, utility deposit, notice dates ----
import { ceilKes } from './src/lib/money';
import { utilityDeposit } from './src/lib/utilities';
import { addMonths } from './src/lib/notice';
import { computeLateFee as clf, periodAmount as pa } from './src/lib/billing';
{
  let ok5 = 0; const t5 = (c: boolean, m: string) => { if (!c) { console.log('FAIL', m); process.exitCode = 1; } else ok5++; };
  t5(ceilKes(20032) === 20100, '200.32 rounds UP to 201');
  t5(ceilKes(20000) === 20000, 'whole shilling unchanged');
  t5(ceilKes(20001) === 20100, 'one cent over rounds up');
  t5(ceilKes(0) === 0, 'zero stays zero');
  t5(pa(1500000, 10 / 31) === 483900, 'prorated rent rounds up to a whole shilling');
  t5(clf({ grace_days: 0, fee_type: 'percent', fee_value: 500, max_fee: null }, 12345) === 700, 'percent late fee rounds up');
  t5(utilityDeposit(100000, 10) === 10000, 'rent 1,000 -> utility deposit 100');
  t5(utilityDeposit(3333300, 10) === 333400, 'utility deposit rounds up');
  t5(addMonths('2026-12-14', 1) === '2027-01-14', 'one month later');
  t5(addMonths('2026-01-31', 1) === '2026-02-28', 'clamps to month end');
  t5(addMonths('2026-12-31', 2) === '2027-02-28', 'crosses year');
  console.log(`${ok5}/11 phase-5 unit checks passed`);
}
