// A tenant ends a lease by giving one month's notice, then vacates on the date they chose.
import type { Env } from '../types';
import { addDays, daysInMonth, diffDays, today } from './dates';
import { invoiceItems } from './invoicing';
import { notifyStaff, notifyUser } from './notify';
import { conflict, notFound, unprocessable } from './errors';

/** Calendar-month arithmetic on YYYY-MM-DD, clamping the day (31 Jan + 1 month = 28/29 Feb). */
export function addMonths(iso: string, n: number): string {
  const y = Number(iso.slice(0, 4)); const m = Number(iso.slice(5, 7)) - 1 + n; const d = Number(iso.slice(8, 10));
  const yy = y + Math.floor(m / 12); const mm = ((m % 12) + 12) % 12;
  return `${yy}-${String(mm + 1).padStart(2, '0')}-${String(Math.min(d, daysInMonth(yy, mm + 1))).padStart(2, '0')}`;
}

export async function giveNotice(env: Env, o: {
  orgId: string; leaseId: string; vacateDate: string; reason?: string | null; enforceMinNotice: boolean; byUserId: string | null; byTenant: boolean;
}) {
  const l = await env.DB.prepare(
    `SELECT l.*, un.unit_number, p.name AS property_name, tu.full_name AS tenant_name, t.user_id AS tenant_user
     FROM leases l JOIN units un ON un.id = l.unit_id JOIN properties p ON p.id = un.property_id JOIN tenants t ON t.id = l.tenant_id LEFT JOIN users tu ON tu.id = t.user_id
     WHERE l.id = ? AND l.organization_id = ?`,
  ).bind(o.leaseId, o.orgId).first<any>();
  if (!l) throw notFound('Lease not found');
  if (l.status !== 'active') throw conflict('Only an active lease can be ended', 'not_active');
  if (l.notice_date) throw conflict(`Notice was already given on ${l.notice_date}; the move-out date is ${l.vacate_date}`, 'notice_already_given');

  const t0 = today();
  const earliest = addMonths(t0, 1);
  if (o.enforceMinNotice && o.vacateDate < earliest) {
    throw unprocessable(`A full month's notice is required. The earliest move-out date is ${earliest}.`, 'notice_too_short');
  }
  if (o.vacateDate < t0) throw unprocessable('The move-out date cannot be in the past', 'invalid_dates');
  if (o.vacateDate <= l.start_date) throw unprocessable('The move-out date must be after the lease start', 'invalid_dates');

  const newEnd = o.vacateDate < l.end_date ? o.vacateDate : l.end_date;
  const now = new Date().toISOString();
  const upd = await env.DB.prepare(
    `UPDATE leases SET notice_date = ?, vacate_date = ?, notice_reason = ?, original_end_date = end_date, end_date = ?, updated_at = ?
     WHERE id = ? AND status = 'active' AND notice_date IS NULL`,
  ).bind(t0, o.vacateDate, o.reason ?? null, newEnd, now, l.id).run();
  if (upd.meta.changes !== 1) throw conflict('Notice was already given', 'notice_already_given');

  // rent that has not been paid yet stops at the move-out date
  const { results: open } = await env.DB.prepare(
    `SELECT id, period_start, period_end FROM invoices WHERE lease_id = ? AND kind = 'rent' AND status IN ('pending','overdue') AND amount_paid = 0 AND period_end > ?`,
  ).bind(l.id, o.vacateDate).all<any>();
  const { results: charges } = await env.DB.prepare('SELECT name, amount, frequency FROM lease_charges WHERE lease_id = ?').bind(l.id).all<any>();
  for (const i of open) {
    if (i.period_start > o.vacateDate) {
      await env.DB.prepare(`UPDATE invoices SET status = 'cancelled', notes = 'Cancelled: tenant gives notice to vacate', updated_at = ? WHERE id = ?`).bind(now, i.id).run();
      continue;
    }
    const days = diffDays(o.vacateDate, i.period_start) + 1;
    const factor = Math.min(1, days / daysInMonth(Number(i.period_start.slice(0, 4)), Number(i.period_start.slice(5, 7))));
    const items = invoiceItems(l.rent_amount, charges, { factor, days }, i.period_start === l.start_date);
    await env.DB.prepare(`UPDATE invoices SET amount = ?, items = ?, period_end = ?, notes = ?, updated_at = ? WHERE id = ?`)
      .bind(items.reduce((a, x) => a + x.amount, 0), JSON.stringify(items), o.vacateDate, `Prorated rent for ${days} day${days === 1 ? '' : 's'} (moving out ${o.vacateDate})`, now, i.id).run();
  }

  await notifyStaff(env, o.orgId, {
    type: 'notice', title: 'Notice to vacate',
    body: `${l.tenant_name ?? 'Tenant'} · ${l.property_name} ${l.unit_number} will vacate on ${o.vacateDate}.`, data: { leaseId: l.id }, sms: true,
  });
  if (o.byTenant && l.tenant_user) {
    await notifyUser(env, {
      userId: l.tenant_user, type: 'notice', title: 'Notice received',
      body: `Your move-out date is ${o.vacateDate}. Rent stops on that date; your deposits are refunded after the caretaker clears the unit.`, data: { leaseId: l.id },
    });
  }
  return { noticeDate: t0, vacateDate: o.vacateDate, earliestAllowed: earliest, lastDay: addDays(o.vacateDate, 0) };
}
