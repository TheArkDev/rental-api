// Garbage collection service per property: shown in the lease, billed monthly, receipts like any other bill.
import type { Env } from '../types';
import { addDays, today as todayOf } from './dates';
import { newInvoiceNumber } from './billing';
import { applyCredits } from './credits';
import { ceilKes, toKes } from './money';
import { notifyUser } from './notify';

export const GARBAGE_PAYMENT_METHODS = ['mpesa', 'mpesa_paybill', 'mpesa_till', 'cash', 'bank', 'other'] as const;
export const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;

export const garbageDto = (g: any) => g && ({
  id: g.id, propertyId: g.property_id, providerName: g.provider_name, providerPhone: g.provider_phone,
  collectionDays: JSON.parse(g.collection_days ?? '[]'), collectionTime: g.collection_time, fee: toKes(g.fee),
  billingMode: g.billing_mode, paymentMethod: g.payment_method, paymentDetails: g.payment_details, notes: g.notes, isActive: !!g.is_active,
});

export const getGarbageService = (env: Env, propertyId: string) =>
  env.DB.prepare('SELECT * FROM garbage_services WHERE property_id = ? AND is_active = 1').bind(propertyId).first<any>();

/**
 * Creates the monthly garbage invoice (kind 'garbage', its own receipt when paid) for every active lease at a property
 * with a garbage service, `INVOICE_LEAD_DAYS` before the month starts. Idempotent through invoices.ref.
 */
export async function generateGarbageInvoices(env: Env, todayStr: string, lead = 5): Promise<number> {
  const target = addDays(todayStr, lead).slice(0, 7);
  const monthStart = `${target}-01`;
  const { results } = await env.DB.prepare(
    `SELECT l.id AS lease_id, l.organization_id, l.start_date, l.end_date, t.user_id AS tenant_user, g.fee, g.provider_name, g.billing_mode
     FROM leases l JOIN units un ON un.id = l.unit_id JOIN garbage_services g ON g.property_id = un.property_id AND g.is_active = 1 AND g.fee > 0
     JOIN tenants t ON t.id = l.tenant_id
     WHERE l.status = 'active' AND l.end_date >= ? AND (l.vacate_date IS NULL OR l.vacate_date >= ?)`,
  ).bind(monthStart, monthStart).all<any>();
  let created = 0;
  for (const l of results) {
    const due = l.start_date > monthStart ? l.start_date : monthStart;
    const amount = ceilKes(l.fee);
    const ins = await env.DB.prepare(
      `INSERT OR IGNORE INTO invoices (id, organization_id, lease_id, invoice_number, amount, due_date, status, notes, kind, items, ref)
       VALUES (?,?,?,?,?,?, 'pending', ?, 'garbage', ?, ?)`,
    ).bind(crypto.randomUUID(), l.organization_id, l.lease_id, newInvoiceNumber(due), amount, due,
      `Garbage collection ${target} (${l.provider_name})`, JSON.stringify([{ label: `Garbage collection, ${l.provider_name}`, amount }]), `garbage:${target}`).run();
    if (ins.meta.changes !== 1) continue;
    created++;
    if (l.tenant_user) {
      await notifyUser(env, { userId: l.tenant_user, type: 'invoice', title: 'Garbage collection fee', body: `KES ${toKes(amount).toLocaleString('en-KE')} for ${target}, due ${due}`, sms: true });
    }
    await applyCredits(env, l.lease_id).catch((e) => console.error('applyCredits failed', e));
  }
  return created;
}

export const paymentInstructions = (g: any): string | null =>
  g ? `${g.payment_method.replace('_', ' ')}${g.payment_details ? `: ${g.payment_details}` : ''}` : null;

export { todayOf };
