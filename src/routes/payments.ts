import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../types';
import { validate } from '../lib/validate';
import { notFound } from '../lib/errors';
import { audit } from '../lib/audit';
import { isoDate, isoMonth, today } from '../lib/dates';
import { staffGuard, orgOf } from '../lib/ctx';
import { kesPositive } from '../lib/money';
import { allocatePayment, applyPayment } from '../lib/payments';
import { INVOICE_SELECT } from '../lib/invoicing';
import { loadReceipt, signReceiptToken } from '../lib/receipt';
import { initiateStk, stkStatus } from '../lib/stk';
import { normalizeKePhone } from '../lib/phone';
import { paymentDto } from './invoices';

const r = new Hono<AppEnv>();
r.use('*', staffGuard);

const phoneSchema = z.string().transform((v, ctx) => {
  const p = normalizeKePhone(v);
  if (!p) ctx.addIssue({ code: 'custom', message: 'Invalid Kenyan phone number' });
  return p as string;
});

const PAY_SELECT = `SELECT pay.*, tu.full_name AS tenant_name, un.unit_number, p.name AS property_name, i.invoice_number
  FROM payments pay JOIN leases l ON l.id = pay.lease_id JOIN tenants t ON t.id = l.tenant_id LEFT JOIN users tu ON tu.id = t.user_id
  JOIN units un ON un.id = l.unit_id JOIN properties p ON p.id = un.property_id LEFT JOIN invoices i ON i.id = pay.invoice_id`;

// GET /api/payments?month=&tenantId=&invoiceId=&leaseId=&method=
r.get(
  '/',
  validate('query', z.object({
    month: isoMonth.optional(), tenantId: z.string().optional(), invoiceId: z.string().optional(), leaseId: z.string().optional(),
    method: z.enum(['mpesa', 'bank_transfer', 'card', 'cash', 'other']).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(100), offset: z.coerce.number().int().min(0).default(0),
  })),
  async (c) => {
    const q = c.req.valid('query');
    const where = ['pay.organization_id = ?'];
    const params: unknown[] = [orgOf(c)];
    if (q.month) { where.push('substr(pay.paid_at, 1, 7) = ?'); params.push(q.month); }
    if (q.tenantId) { where.push('t.id = ?'); params.push(q.tenantId); }
    if (q.invoiceId) { where.push('pay.invoice_id = ?'); params.push(q.invoiceId); }
    if (q.leaseId) { where.push('pay.lease_id = ?'); params.push(q.leaseId); }
    if (q.method) { where.push('pay.payment_method = ?'); params.push(q.method); }
    const { results } = await c.env.DB.prepare(`${PAY_SELECT} WHERE ${where.join(' AND ')} ORDER BY pay.paid_at DESC LIMIT ? OFFSET ?`)
      .bind(...params, q.limit, q.offset).all();
    return c.json({ data: results.map(paymentDto), paging: { limit: q.limit, offset: q.offset } });
  },
);

// POST /api/payments — staff records a payment received (cash, bank, M-Pesa paybill, card)
r.post(
  '/',
  validate('json', z.object({
    invoiceId: z.string().min(1),
    amount: kesPositive,
    method: z.enum(['mpesa', 'bank_transfer', 'card', 'cash', 'other']),
    transactionRef: z.string().trim().min(3).max(100).optional(),
    paidAt: isoDate.optional(),
    notes: z.string().max(500).optional(),
  }).refine((b) => b.method !== 'mpesa' || !!b.transactionRef, { message: 'M-Pesa code is required', path: ['transactionRef'] })),
  async (c) => {
    const b = c.req.valid('json');
    const res = await applyPayment(c.env, {
      orgId: orgOf(c), invoiceId: b.invoiceId, amount: b.amount, method: b.method, ref: b.transactionRef?.toUpperCase() ?? null,
      paidAt: b.paidAt ? `${b.paidAt}T09:00:00.000Z` : undefined, recordedBy: c.get('user').id, notes: b.notes ?? null, strict: true,
    });
    await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'payment.create', entityType: 'payment', entityId: res.paymentIds[0], after: { ...b, receipt: res.receiptNumbers[0] } });
    const pay = await c.env.DB.prepare(`${PAY_SELECT} WHERE pay.id = ?`).bind(res.paymentIds[0]).first();
    const inv = await c.env.DB.prepare(`${INVOICE_SELECT} WHERE i.id = ?`).bind(b.invoiceId).first<any>();
    return c.json({ data: { payment: paymentDto(pay), invoiceStatus: inv?.status, invoiceBalance: inv ? (inv.total_amount - inv.amount_paid) / 100 : null } }, 201);
  },
);

// POST /api/payments/mpesa/stk-push — staff triggers the M-Pesa prompt on a tenant's phone
r.post(
  '/mpesa/stk-push',
  validate('json', z.object({ invoiceId: z.string().min(1), phone: phoneSchema.optional(), amount: kesPositive.optional() })),
  async (c) => {
    const b = c.req.valid('json');
    const inv = await c.env.DB.prepare(
      `SELECT i.id, tu.phone FROM invoices i JOIN leases l ON l.id = i.lease_id JOIN tenants t ON t.id = l.tenant_id LEFT JOIN users tu ON tu.id = t.user_id
       WHERE i.id = ? AND i.organization_id = ?`,
    ).bind(b.invoiceId, orgOf(c)).first<{ id: string; phone: string | null }>();
    if (!inv) throw notFound('Invoice not found');
    const out = await initiateStk(c.env, {
      orgId: orgOf(c), invoiceId: b.invoiceId, userId: c.get('user').id, phone: b.phone ?? inv.phone ?? '', amountCents: b.amount,
    });
    return c.json({ data: out }, 201);
  },
);

// GET /api/payments/mpesa/status/:checkoutRequestId
r.get('/mpesa/status/:id', async (c) => c.json({ data: await stkStatus(c.env, c.req.param('id'), { orgId: orgOf(c) }) }));

// GET /api/payments/unallocated — money received after an invoice was already settled (e.g. double M-Pesa)
r.get('/unallocated', async (c) => {
  const { results } = await c.env.DB.prepare(`${PAY_SELECT} WHERE pay.organization_id = ? AND pay.invoice_id IS NULL AND pay.kind = 'rent' ORDER BY pay.paid_at DESC LIMIT 100`).bind(orgOf(c)).all();
  return c.json({ data: results.map(paymentDto) });
});

// POST /api/payments/:id/allocate { invoiceId } — apply an unallocated payment to another invoice of the same lease
r.post('/:id/allocate', validate('json', z.object({ invoiceId: z.string().min(1) })), async (c) => {
  await allocatePayment(c.env, { orgId: orgOf(c), paymentId: c.req.param('id'), invoiceId: c.req.valid('json').invoiceId });
  await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'payment.allocate', entityType: 'payment', entityId: c.req.param('id'), after: c.req.valid('json') });
  const p = await c.env.DB.prepare(`${PAY_SELECT} WHERE pay.id = ?`).bind(c.req.param('id')).first();
  return c.json({ data: paymentDto(p) });
});

// GET /api/payments/:id
r.get('/:id', async (c) => {
  const p = await c.env.DB.prepare(`${PAY_SELECT} WHERE pay.id = ? AND pay.organization_id = ?`).bind(c.req.param('id'), orgOf(c)).first();
  if (!p) throw notFound('Payment not found');
  return c.json({ data: paymentDto(p) });
});

// GET /api/payments/:id/receipt — receipt data for in-app display
r.get('/:id/receipt', async (c) => {
  const rc = await loadReceipt(c.env, c.req.param('id'), orgOf(c));
  if (!rc) throw notFound('Payment not found');
  return c.json({ data: rc });
});

// POST /api/payments/:id/receipt-link — short-lived public URL of the printable receipt
r.post('/:id/receipt-link', async (c) => {
  const id = c.req.param('id');
  if (!(await loadReceipt(c.env, id, orgOf(c)))) throw notFound('Payment not found');
  const token = await signReceiptToken(c.env, id, orgOf(c));
  const base = (c.env.PUBLIC_URL ?? new URL(c.req.url).origin).replace(/\/$/, '');
  return c.json({ data: { url: `${base}/api/receipts/${token}`, expiresInSeconds: 900 } });
});

export default r;
