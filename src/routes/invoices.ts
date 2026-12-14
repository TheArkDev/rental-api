import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../types';
import { validate } from '../lib/validate';
import { badRequest, conflict, notFound } from '../lib/errors';
import { audit } from '../lib/audit';
import { isoDate, isoMonth, today } from '../lib/dates';
import { nowIso } from '../lib/sql';
import { staffGuard, orgOf } from '../lib/ctx';
import { ceilKes, kes, kesPositive, toKes } from '../lib/money';
import { applyCredits } from '../lib/credits';
import { effectiveStatus, newInvoiceNumber } from '../lib/billing';
import { generateInvoices, INVOICE_SELECT, money } from '../lib/invoicing';
import { notifyUser } from '../lib/notify';

export const invoiceDto = (i: any, todayStr = today()) => ({
  id: i.id,
  invoiceNumber: i.invoice_number,
  leaseId: i.lease_id,
  tenantId: i.tenant_id,
  tenantName: i.tenant_name,
  propertyId: i.property_id,
  propertyName: i.property_name,
  unitNumber: i.unit_number,
  amount: toKes(i.amount),
  lateFee: toKes(i.late_fee),
  total: toKes(i.total_amount),
  amountPaid: toKes(i.amount_paid),
  balance: toKes(Math.max(0, i.total_amount - i.amount_paid)),
  dueDate: i.due_date,
  periodStart: i.period_start,
  periodEnd: i.period_end,
  status: effectiveStatus(i, todayStr),
  notes: i.notes,
  kind: i.kind ?? 'rent',
  items: i.items ? (JSON.parse(i.items) as { label: string; amount: number }[]).map((x) => ({ label: x.label, amount: toKes(x.amount) })) : [],
  createdAt: i.created_at,
});

export const paymentDto = (p: any) => ({
  id: p.id,
  invoiceId: p.invoice_id,
  leaseId: p.lease_id,
  amount: toKes(p.amount),
  method: p.payment_method,
  reference: p.transaction_ref,
  receiptNumber: p.receipt_number,
  kind: p.kind,
  paidAt: p.paid_at,
  notes: p.notes,
  ...(p.tenant_name !== undefined && { tenantName: p.tenant_name, unitNumber: p.unit_number, propertyName: p.property_name, invoiceNumber: p.invoice_number }),
});

const r = new Hono<AppEnv>();
r.use('*', staffGuard);

const OPEN = `i.status IN ('pending','partial','overdue')`;

// GET /api/invoices?month=YYYY-MM&status=all|unpaid|overdue|paid|cancelled&propertyId=&tenantId=&leaseId=
r.get(
  '/',
  validate('query', z.object({
    month: isoMonth.optional(),
    status: z.enum(['all', 'unpaid', 'overdue', 'paid', 'cancelled']).default('all'),
    propertyId: z.string().optional(),
    tenantId: z.string().optional(),
    leaseId: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(200).default(100),
    offset: z.coerce.number().int().min(0).default(0),
  })),
  async (c) => {
    const q = c.req.valid('query');
    const t = today();
    const where = ['i.organization_id = ?'];
    const params: unknown[] = [orgOf(c)];
    if (q.month) { where.push('substr(i.due_date, 1, 7) = ?'); params.push(q.month); }
    if (q.propertyId) { where.push('p.id = ?'); params.push(q.propertyId); }
    if (q.tenantId) { where.push('t.id = ?'); params.push(q.tenantId); }
    if (q.leaseId) { where.push('i.lease_id = ?'); params.push(q.leaseId); }
    if (q.status === 'unpaid') where.push(`${OPEN} AND i.amount_paid < i.total_amount`);
    else if (q.status === 'overdue') { where.push(`${OPEN} AND i.amount_paid < i.total_amount AND i.due_date < ?`); params.push(t); }
    else if (q.status === 'paid') where.push(`i.status = 'paid'`);
    else if (q.status === 'cancelled') where.push(`i.status = 'cancelled'`);
    else where.push(`i.status != 'draft'`);
    const { results } = await c.env.DB.prepare(
      `${INVOICE_SELECT} WHERE ${where.join(' AND ')} ORDER BY i.due_date DESC, i.invoice_number LIMIT ? OFFSET ?`,
    ).bind(...params, q.limit, q.offset).all();
    return c.json({ data: results.map((i) => invoiceDto(i, t)), paging: { limit: q.limit, offset: q.offset } });
  },
);

// GET /api/invoices/summary?month=YYYY-MM — numbers for the rent-collection header cards
r.get('/summary', validate('query', z.object({ month: isoMonth.optional() })), async (c) => {
  const t = today();
  const month = c.req.valid('query').month ?? t.slice(0, 7);
  const row = await c.env.DB.prepare(
    `SELECT COALESCE(SUM(total_amount),0) AS expected,
            COALESCE(SUM(MIN(amount_paid, total_amount)),0) AS collected,
            COUNT(*) AS n,
            COALESCE(SUM(CASE WHEN amount_paid >= total_amount THEN 1 ELSE 0 END),0) AS paid_n,
            COALESCE(SUM(CASE WHEN amount_paid < total_amount AND due_date < ? THEN 1 ELSE 0 END),0) AS overdue_n
     FROM invoices WHERE organization_id = ? AND status NOT IN ('cancelled','draft') AND substr(due_date,1,7) = ?`,
  ).bind(t, orgOf(c), month).first<any>();
  const expected = row.expected as number;
  const collected = row.collected as number;
  return c.json({
    data: {
      month, expected: toKes(expected), collected: toKes(collected), outstanding: toKes(Math.max(0, expected - collected)),
      collectionRate: expected ? Math.round((collected / expected) * 1000) / 10 : 0,
      invoiceCount: row.n, paidCount: row.paid_n, overdueCount: row.overdue_n,
    },
  });
});

// POST /api/invoices/generate — run the invoice generator now (all leases, or one)
r.post('/generate', validate('json', z.object({ leaseId: z.string().optional() })), async (c) => {
  const { leaseId } = c.req.valid('json');
  if (leaseId && !(await c.env.DB.prepare('SELECT 1 FROM leases WHERE id = ? AND organization_id = ?').bind(leaseId, orgOf(c)).first()))
    throw notFound('Lease not found');
  const created = await generateInvoices(c.env, today(), { orgId: orgOf(c), leaseId });
  await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'invoice.generate', after: { created, leaseId } });
  return c.json({ data: { created } });
});

// POST /api/invoices — a one-off charge (water bill, repair recharge...). Rent invoices come from the generator.
r.post(
  '/',
  validate('json', z.object({
    leaseId: z.string().min(1), amount: kesPositive, dueDate: isoDate, notes: z.string().min(2).max(500),
  })),
  async (c) => {
    const b = c.req.valid('json');
    const lease = await c.env.DB.prepare(`SELECT id, status FROM leases WHERE id = ? AND organization_id = ? AND status IN ('active','renewed')`)
      .bind(b.leaseId, orgOf(c)).first();
    if (!lease) throw notFound('Active lease not found');
    const id = crypto.randomUUID();
    await c.env.DB.prepare(
      `INSERT INTO invoices (id, organization_id, lease_id, invoice_number, amount, due_date, status, notes, kind, items) VALUES (?,?,?,?,?,?, 'pending', ?, 'charge', ?)`,
    ).bind(id, orgOf(c), b.leaseId, newInvoiceNumber(b.dueDate), ceilKes(b.amount), b.dueDate, b.notes, JSON.stringify([{ label: b.notes, amount: ceilKes(b.amount) }])).run();
    await applyCredits(c.env, b.leaseId).catch((e) => console.error('applyCredits failed', e));
    await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'invoice.create', entityType: 'invoice', entityId: id });
    const row = await c.env.DB.prepare(`${INVOICE_SELECT} WHERE i.id = ?`).bind(id).first();
    return c.json({ data: invoiceDto(row) }, 201);
  },
);

const getInvoice = (c: any, id: string) =>
  c.env.DB.prepare(`${INVOICE_SELECT} WHERE i.id = ? AND i.organization_id = ?`).bind(id, orgOf(c)).first();

// GET /api/invoices/:id — includes the payments applied to it
r.get('/:id', async (c) => {
  const i = await getInvoice(c, c.req.param('id'));
  if (!i) throw notFound('Invoice not found');
  const { results } = await c.env.DB.prepare('SELECT * FROM payments WHERE invoice_id = ? ORDER BY paid_at').bind(i.id).all();
  return c.json({ data: { ...invoiceDto(i), payments: results.map(paymentDto) } });
});

// PATCH /api/invoices/:id — adjust notes, due date or waive/change the late fee
r.patch(
  '/:id',
  validate('json', z.object({ notes: z.string().max(500), dueDate: isoDate, lateFee: kes }).partial()),
  async (c) => {
    const id = c.req.param('id');
    const i: any = await getInvoice(c, id);
    if (!i) throw notFound('Invoice not found');
    if (i.status === 'cancelled') throw conflict('Cancelled invoices cannot be changed', 'invoice_closed');
    const b = c.req.valid('json');
    const next = {
      due_date: b.dueDate ?? i.due_date,
      late_fee: b.lateFee !== undefined ? ceilKes(b.lateFee) : i.late_fee,
      notes: b.notes ?? i.notes,
    };
    const total = i.amount + next.late_fee;
    if (b.lateFee !== undefined && total < i.amount_paid) throw badRequest('Late fee cannot be lower than what is already paid on top of rent', 'invalid_fee');
    const status = effectiveStatus({ status: i.status, total_amount: total, amount_paid: i.amount_paid, due_date: next.due_date }, today());
    await c.env.DB.prepare('UPDATE invoices SET due_date = ?, late_fee = ?, notes = ?, status = ?, updated_at = ? WHERE id = ?')
      .bind(next.due_date, next.late_fee, next.notes, status, nowIso(), id).run();
    await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'invoice.update', entityType: 'invoice', entityId: id, before: { lateFee: toKes(i.late_fee), dueDate: i.due_date }, after: b });
    return c.json({ data: invoiceDto(await getInvoice(c, id)) });
  },
);

// POST /api/invoices/:id/cancel — only invoices with no payments on them
r.post('/:id/cancel', async (c) => {
  const id = c.req.param('id');
  const i: any = await getInvoice(c, id);
  if (!i) throw notFound('Invoice not found');
  if (i.status === 'cancelled') return c.json({ data: invoiceDto(i) });
  if (i.amount_paid > 0) throw conflict('This invoice already has payments recorded', 'has_payments');
  await c.env.DB.prepare(`UPDATE invoices SET status = 'cancelled', updated_at = ? WHERE id = ?`).bind(nowIso(), id).run();
  await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'invoice.cancel', entityType: 'invoice', entityId: id });
  return c.json({ data: invoiceDto(await getInvoice(c, id)) });
});

// POST /api/invoices/:id/send-reminder
r.post('/:id/send-reminder', async (c) => {
  const i: any = await getInvoice(c, c.req.param('id'));
  if (!i) throw notFound('Invoice not found');
  const owing = Math.max(0, i.total_amount - i.amount_paid);
  if (!owing || i.status === 'cancelled') throw conflict('Nothing is owing on this invoice', 'nothing_owing');
  const t = await c.env.DB.prepare('SELECT user_id FROM tenants WHERE id = ?').bind(i.tenant_id).first<{ user_id: string | null }>();
  if (!t?.user_id) throw conflict('This tenant has no login or phone to notify', 'no_contact');
  const late = i.due_date < today();
  await notifyUser(c.env, {
    userId: t.user_id, type: 'rent_reminder', title: late ? 'Rent overdue' : 'Rent reminder',
    body: `${money(owing)} ${late ? 'was due' : 'is due'} ${i.due_date} (${i.invoice_number})`, data: { invoiceId: i.id }, sms: true,
  });
  await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'invoice.reminder', entityType: 'invoice', entityId: i.id });
  return c.json({ data: { ok: true } });
});

export default r;
