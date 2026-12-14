import type { Env } from '../types';
import { addDays, diffDays, today as todayOf } from './dates';
import { isUniqueOn } from './sql';
import { billingPeriods, computeLateFee, lateFeeApplies, newInvoiceNumber, periodAmount, type LateFeeRule } from './billing';
import { notifyStaff, notifyUser } from './notify';
import { ceilKes, toKes } from './money';
import { applyCredits, sweepCredits } from './credits';
import { generateGarbageInvoices } from './garbage';
import { requestWaterReadings } from './utilities';

export const INVOICE_SELECT = `
  SELECT i.*, t.id AS tenant_id, tu.full_name AS tenant_name, un.unit_number, p.name AS property_name, p.id AS property_id
  FROM invoices i
  JOIN leases l ON l.id = i.lease_id
  JOIN tenants t ON t.id = l.tenant_id
  LEFT JOIN users tu ON tu.id = t.user_id
  JOIN units un ON un.id = l.unit_id
  JOIN properties p ON p.id = un.property_id`;

const kesFmt = (cents: number) => `KES ${toKes(cents).toLocaleString('en-KE', { maximumFractionDigits: 2 })}`;
export const money = kesFmt;

const KIND_LABEL: Record<string, string> = { rent: 'Rent', water: 'Water bill', garbage: 'Garbage fee', utility_deposit: 'Deposit', charge: 'Charge' };

const leadDays = (env: Env) => Math.max(0, Math.min(30, Number(env.INVOICE_LEAD_DAYS ?? 5) || 5));

type LeaseRow = {
  id: string; organization_id: string; tenant_id: string; start_date: string; end_date: string;
  rent_amount: number; payment_day: number; last_period: string | null; tenant_user: string | null;
};

const LEASE_SQL = `
  SELECT l.id, l.organization_id, l.tenant_id, l.start_date, l.end_date, l.rent_amount, l.payment_day,
         (SELECT MAX(period_start) FROM invoices WHERE lease_id = l.id) AS last_period, t.user_id AS tenant_user
  FROM leases l JOIN tenants t ON t.id = l.tenant_id
  WHERE (l.status = 'active' OR (l.status = 'renewed' AND l.end_date >= ?))`;

/** Line items of a rent invoice: the rent, the monthly charges the landlord disclosed, and (on the first invoice) the one-off ones. */
export function invoiceItems(
  rentCents: number, charges: { name: string; amount: number; frequency: string }[],
  p: { factor: number; days: number }, includeOneTime: boolean,
): { label: string; amount: number }[] {
  const items = [{ label: p.factor < 1 ? `Rent (${p.days} days)` : 'Rent', amount: periodAmount(rentCents, p.factor) }];
  for (const ch of charges) {
    if (ch.frequency === 'monthly') items.push({ label: ch.name, amount: periodAmount(ch.amount, p.factor) });
    else if (includeOneTime) items.push({ label: ch.name, amount: ceilKes(ch.amount) });
  }
  return items;
}

/** Creates every rent invoice that is due within the lead window and does not exist yet. Idempotent. */
export async function generateForLease(env: Env, l: LeaseRow, todayStr: string): Promise<number> {
  const periods = billingPeriods(
    { startDate: l.start_date, endDate: l.end_date, paymentDay: l.payment_day },
    { after: l.last_period, through: addDays(todayStr, leadDays(env)), max: 12 },
  );
  let created = 0;
  // other charges the landlord disclosed in the lease: monthly ones go on every rent invoice, one-off ones on the first
  const { results: charges } = await env.DB.prepare('SELECT name, amount, frequency FROM lease_charges WHERE lease_id = ?').bind(l.id).all<{ name: string; amount: number; frequency: string }>();
  for (const p of periods) {
    const items = invoiceItems(l.rent_amount, charges, p, l.last_period === null && p.periodStart === l.start_date);
    if (items[0]!.amount <= 0) continue;
    const amount = items.reduce((a, i) => a + i.amount, 0);
    const note = p.factor < 1 ? `Prorated rent for ${p.days} day${p.days === 1 ? '' : 's'}` : null;
    let number = '';
    let inserted = false;
    for (let attempt = 0; attempt < 4 && !inserted; attempt++) {
      number = newInvoiceNumber(p.dueDate);
      try {
        await env.DB.prepare(
          `INSERT INTO invoices (id, organization_id, lease_id, invoice_number, amount, due_date, period_start, period_end, status, notes, kind, items)
           VALUES (?,?,?,?,?,?,?,?,'pending',?, 'rent', ?)`,
        ).bind(crypto.randomUUID(), l.organization_id, l.id, number, amount, p.dueDate, p.periodStart, p.periodEnd, note, JSON.stringify(items)).run();
        inserted = true;
      } catch (e) {
        if (isUniqueOn(e, 'period_start')) break; // another run already created this period
        if (!isUniqueOn(e, 'invoice_number')) throw e;
      }
    }
    if (!inserted) continue;
    created++;
    if (l.tenant_user) {
      await notifyUser(env, {
        userId: l.tenant_user, type: 'invoice', title: 'New rent invoice',
        body: `${number}: ${kesFmt(amount)} due ${p.dueDate}`, data: { number }, sms: true,
      });
    }
  }
  if (created > 0) await applyCredits(env, l.id).catch((e) => console.error('applyCredits failed', e)); // overpayments settle new bills right away
  return created;
}

/** Generate invoices for one lease, or for every billable lease (optionally only one organization). */
export async function generateInvoices(env: Env, todayStr: string, scope: { leaseId?: string; orgId?: string } = {}): Promise<number> {
  const where = [scope.leaseId ? ' AND l.id = ?' : '', scope.orgId ? ' AND l.organization_id = ?' : ''].join('');
  const params: unknown[] = [todayStr];
  if (scope.leaseId) params.push(scope.leaseId);
  if (scope.orgId) params.push(scope.orgId);
  const { results } = await env.DB.prepare(LEASE_SQL + where).bind(...params).all<LeaseRow>();
  let total = 0;
  for (const l of results) total += await generateForLease(env, l, todayStr);
  return total;
}

/** Flags past-due invoices as overdue and applies the late fee once the grace period is over. */
export async function applyOverdueAndLateFees(env: Env, todayStr: string): Promise<{ overdue: number; fees: number }> {
  const now = new Date().toISOString();
  const od = await env.DB.prepare(
    `UPDATE invoices SET status = 'overdue', updated_at = ?
     WHERE status IN ('pending','partial') AND due_date < ? AND amount_paid < total_amount`,
  ).bind(now, todayStr).run();

  const { results } = await env.DB.prepare(
    `SELECT i.id, i.amount, i.due_date, i.invoice_number, t.user_id AS tenant_user,
            r.grace_days, r.fee_type, r.fee_value, r.max_fee
     FROM invoices i
     JOIN leases l ON l.id = i.lease_id
     JOIN tenants t ON t.id = l.tenant_id
     JOIN units u ON u.id = l.unit_id
     JOIN late_fee_rules r ON r.id = (
       SELECT r2.id FROM late_fee_rules r2
       WHERE r2.organization_id = i.organization_id AND r2.is_active = 1
         AND (r2.property_id = u.property_id OR r2.property_id IS NULL)
       ORDER BY (r2.property_id IS NULL) ASC LIMIT 1)
     WHERE i.kind = 'rent' AND i.status IN ('pending','partial','overdue') AND i.late_fee = 0 AND i.amount_paid < i.total_amount
       AND i.due_date < ?`,
  ).bind(todayStr).all<LateFeeRule & { id: string; amount: number; due_date: string; invoice_number: string; tenant_user: string | null }>();

  let fees = 0;
  for (const r of results) {
    if (!lateFeeApplies(r, r.due_date, todayStr)) continue;
    const fee = computeLateFee(r, r.amount);
    if (fee <= 0) continue;
    const res = await env.DB.prepare(
      `UPDATE invoices SET late_fee = ?, status = 'overdue', updated_at = ? WHERE id = ? AND late_fee = 0`,
    ).bind(fee, now, r.id).run();
    if (res.meta.changes === 1) {
      fees++;
      if (r.tenant_user) {
        await notifyUser(env, {
          userId: r.tenant_user, type: 'late_fee', title: 'Late fee applied',
          body: `${r.invoice_number}: a late fee of ${kesFmt(fee)} was added`, data: { invoiceNumber: r.invoice_number }, sms: true,
        });
      }
    }
  }
  return { overdue: od.meta.changes ?? 0, fees };
}

/** Reminders: 3 days before, on the due date, then 1/3/7 days late and weekly after that. */
export async function sendRentReminders(env: Env, todayStr: string): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT i.id, i.kind, i.invoice_number, i.total_amount, i.amount_paid, i.due_date, t.user_id AS tenant_user
     FROM invoices i JOIN leases l ON l.id = i.lease_id JOIN tenants t ON t.id = l.tenant_id
     WHERE i.status IN ('pending','partial','overdue') AND i.amount_paid < i.total_amount
       AND i.due_date BETWEEN ? AND ?`,
  ).bind(addDays(todayStr, -90), addDays(todayStr, 3)).all<any>();
  let sent = 0;
  for (const i of results) {
    if (!i.tenant_user) continue;
    const d = diffDays(i.due_date, todayStr); // >0 days until due, <0 days late
    const fire = d === 3 || d === 0 || d === -1 || d === -3 || (d <= -7 && d % 7 === 0);
    if (!fire) continue;
    const owing = kesFmt(i.total_amount - i.amount_paid);
    const body =
      d > 0 ? `${owing} is due in ${d} days (${i.due_date})` :
      d === 0 ? `${owing} is due today` :
      `${owing} is ${-d} day${d === -1 ? '' : 's'} overdue`;
    const ok = await notifyUser(env, {
      userId: i.tenant_user, type: 'rent_reminder', title: `${KIND_LABEL[i.kind] ?? 'Payment'} ${d >= 0 ? 'reminder' : 'overdue'}`, body,
      data: { invoiceId: i.id }, sms: true, dedupe: `inv:${i.id}:d${d}`,
    });
    if (ok) sent++;
  }
  return sent;
}

/** Tells landlords/managers about leases ending in 60, 30 and 7 days. */
export async function sendLeaseExpiryAlerts(env: Env, todayStr: string): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT l.id, l.organization_id, l.end_date, un.unit_number, p.name AS property_name, tu.full_name AS tenant_name
     FROM leases l JOIN units un ON un.id = l.unit_id JOIN properties p ON p.id = un.property_id
     JOIN tenants t ON t.id = l.tenant_id LEFT JOIN users tu ON tu.id = t.user_id
     WHERE l.status = 'active' AND l.end_date IN (?, ?, ?)`,
  ).bind(addDays(todayStr, 60), addDays(todayStr, 30), addDays(todayStr, 7)).all<any>();
  for (const l of results) {
    const d = diffDays(l.end_date, todayStr);
    await notifyStaff(env, l.organization_id, {
      type: 'lease_expiry', title: 'Lease ending soon',
      body: `${l.tenant_name ?? 'Tenant'} · ${l.property_name} ${l.unit_number} ends in ${d} days (${l.end_date})`,
      data: { leaseId: l.id }, dedupe: `lease:${l.id}:d${d}`,
    });
  }
  return results.length;
}

/** Tells staff (incl. the caretaker) on the day a tenant who gave notice is due to vacate, so the move-out clearance is done. */
export async function sendVacateAlerts(env: Env, todayStr: string): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT l.id, l.organization_id, l.vacate_date, un.unit_number, p.name AS property_name, tu.full_name AS tenant_name
     FROM leases l JOIN units un ON un.id = l.unit_id JOIN properties p ON p.id = un.property_id
     JOIN tenants t ON t.id = l.tenant_id LEFT JOIN users tu ON tu.id = t.user_id
     WHERE l.status = 'active' AND l.vacate_date IN (?, ?) AND NOT EXISTS (SELECT 1 FROM lease_clearances c WHERE c.lease_id = l.id)`,
  ).bind(todayStr, addDays(todayStr, 3)).all<any>();
  for (const l of results) {
    const d = diffDays(l.vacate_date, todayStr);
    await notifyStaff(env, l.organization_id, {
      type: 'vacate', title: d === 0 ? 'Tenant vacating today' : 'Tenant vacating soon',
      body: `${l.tenant_name ?? 'Tenant'} · ${l.property_name} ${l.unit_number} vacates ${l.vacate_date}. Complete the move-out clearance.`,
      data: { leaseId: l.id }, dedupe: `vacate:${l.id}:d${d}`,
    });
  }
  return results.length;
}

/** The daily cron job (also callable from tests with a fixed clock). */
export async function runDaily(env: Env, now: Date = new Date()) {
  const t = todayOf(now);
  const invoices = await generateInvoices(env, t);
  const { overdue, fees } = await applyOverdueAndLateFees(env, t);
  const reminders = await sendRentReminders(env, t);
  const expiries = await sendLeaseExpiryAlerts(env, t);
  const garbage = await generateGarbageInvoices(env, t, leadDays(env));
  const waterRequests = await requestWaterReadings(env, t);
  const credits = await sweepCredits(env);
  const vacating = await sendVacateAlerts(env, t);
  return { date: t, invoices, overdue, lateFees: fees, reminders, expiries, garbage, waterRequests, creditsApplied: credits, vacating };
}
