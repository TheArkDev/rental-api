import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../types';
import { validate } from '../lib/validate';
import { badRequest, conflict, notFound } from '../lib/errors';
import { today } from '../lib/dates';
import { tenantGuard, tenantOf, userOf } from '../lib/ctx';
import { toKes } from '../lib/money';
import { INVOICE_SELECT } from '../lib/invoicing';
import { initiateStk, stkStatus } from '../lib/stk';
import { loadReceipt, signReceiptToken } from '../lib/receipt';
import { notifyStaff } from '../lib/notify';
import { assertOwnUploads } from '../lib/storage';
import { normalizeKePhone } from '../lib/phone';
import { invoiceDto, paymentDto } from './invoices';
import { leaseDto } from './leases';
import { CATEGORIES, createRequest, MAINT_SELECT, maintenanceDto, OPEN_STATUSES } from './maintenance';
import { announcementDto, ANNOUNCEMENT_SELECT } from './announcements';
import { createDocument, documentDto } from './documents';

const r = new Hono<AppEnv>();
r.use('*', tenantGuard);

const OPEN_INV = `i.status IN ('pending','partial','overdue') AND i.amount_paid < i.total_amount`;

async function activeLease(c: any, tenantId: string) {
  return c.env.DB.prepare(
    `SELECT l.*, un.unit_number, un.bedrooms, un.bathrooms, un.id AS uid, p.id AS property_id, p.name AS property_name, p.address
     FROM leases l JOIN units un ON un.id = l.unit_id JOIN properties p ON p.id = un.property_id
     WHERE l.tenant_id = ? AND l.status = 'active' ORDER BY l.start_date DESC LIMIT 1`,
  ).bind(tenantId).first();
}

const leaseView = (l: any) => l && ({
  ...leaseDto(l), unitNumber: l.unit_number, bedrooms: l.bedrooms, bathrooms: l.bathrooms, propertyName: l.property_name, address: l.address,
});

// GET /api/tenant/dashboard
r.get('/dashboard', async (c) => {
  const t = await tenantOf(c);
  const u = userOf(c);
  const t0 = today();
  const lease: any = await activeLease(c, t.id);
  const { results: open } = await c.env.DB.prepare(`${INVOICE_SELECT} WHERE t.id = ? AND ${OPEN_INV} ORDER BY i.due_date ASC`).bind(t.id).all();
  const [maint, unread, org, ann] = await c.env.DB.batch([
    c.env.DB.prepare(`SELECT COUNT(*) AS n FROM maintenance_requests WHERE tenant_id = ? AND status IN ${OPEN_STATUSES}`).bind(t.id),
    c.env.DB.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND is_read = 0').bind(u.id),
    c.env.DB.prepare('SELECT name, phone, email FROM organizations WHERE id = ?').bind(t.organization_id),
    c.env.DB.prepare(`${ANNOUNCEMENT_SELECT} WHERE a.organization_id = ? AND (a.property_id IS NULL OR a.property_id = ?) ORDER BY a.created_at DESC LIMIT 3`)
      .bind(t.organization_id, lease?.property_id ?? null),
  ]);
  const invoices = open.map((i) => invoiceDto(i, t0));
  const balance = open.reduce((a: number, i: any) => a + (i.total_amount - i.amount_paid), 0);
  return c.json({
    data: {
      lease: leaseView(lease),
      balance: toKes(balance),
      nextInvoice: invoices[0] ?? null,
      openInvoices: invoices,
      openMaintenance: (maint!.results[0] as any).n,
      unreadNotifications: (unread!.results[0] as any).n,
      management: org!.results[0] ?? null,
      announcements: (ann!.results as any[]).map(announcementDto),
    },
  });
});

// GET /api/tenant/lease
r.get('/lease', async (c) => {
  const t = await tenantOf(c);
  const l: any = await activeLease(c, t.id);
  return c.json({ data: { ...leaseView(l), documentUrl: l?.document_key ? `/api/files/${l.document_key}` : null } });
});

// GET /api/tenant/invoices
r.get('/invoices', async (c) => {
  const t = await tenantOf(c);
  const t0 = today();
  const { results } = await c.env.DB.prepare(`${INVOICE_SELECT} WHERE t.id = ? AND i.status NOT IN ('draft','cancelled') ORDER BY i.due_date DESC LIMIT 100`).bind(t.id).all();
  return c.json({ data: results.map((i) => invoiceDto(i, t0)) });
});

// GET /api/tenant/invoices/:id
r.get('/invoices/:id', async (c) => {
  const t = await tenantOf(c);
  const i = await c.env.DB.prepare(`${INVOICE_SELECT} WHERE i.id = ? AND t.id = ?`).bind(c.req.param('id'), t.id).first();
  if (!i) throw notFound('Invoice not found');
  const { results } = await c.env.DB.prepare('SELECT * FROM payments WHERE invoice_id = ? ORDER BY paid_at').bind(c.req.param('id')).all();
  return c.json({ data: { ...invoiceDto(i), payments: results.map(paymentDto) } });
});

// GET /api/tenant/payments — receipts history
r.get('/payments', async (c) => {
  const t = await tenantOf(c);
  const { results } = await c.env.DB.prepare(
    `SELECT pay.*, i.invoice_number FROM payments pay JOIN leases l ON l.id = pay.lease_id LEFT JOIN invoices i ON i.id = pay.invoice_id
     WHERE l.tenant_id = ? ORDER BY pay.paid_at DESC LIMIT 100`,
  ).bind(t.id).all<any>();
  return c.json({ data: results.map((p) => ({ ...paymentDto(p), invoiceNumber: p.invoice_number })) });
});

// POST /api/tenant/payments — start an M-Pesa STK push for one of my invoices
r.post(
  '/payments',
  validate('json', z.object({
    invoiceId: z.string().min(1),
    phone: z.string().optional(),
    amount: z.number().positive().max(10_000_000).optional(), // KES
  })),
  async (c) => {
    const t = await tenantOf(c);
    const b = c.req.valid('json');
    const me = await c.env.DB.prepare('SELECT phone FROM users WHERE id = ?').bind(t.user_id).first<{ phone: string | null }>();
    if (b.phone && !normalizeKePhone(b.phone)) throw badRequest('Enter a valid Safaricom number (e.g. 0712345678)', 'invalid_phone');
    const out = await initiateStk(c.env, {
      orgId: t.organization_id, invoiceId: b.invoiceId, userId: t.user_id, phone: b.phone ?? me?.phone ?? '',
      amountCents: b.amount != null ? Math.round(b.amount * 100) : undefined, tenantUserId: t.user_id,
    });
    return c.json({ data: out }, 201);
  },
);

// GET /api/tenant/payments/status/:checkoutRequestId — the app polls this after the STK prompt
r.get('/payments/status/:id', async (c) => {
  const t = await tenantOf(c);
  return c.json({ data: await stkStatus(c.env, c.req.param('id'), { orgId: t.organization_id, userId: t.user_id }) });
});

// GET /api/tenant/payments/:id/receipt and POST .../receipt-link
r.get('/payments/:id/receipt', async (c) => {
  const t = await tenantOf(c);
  const rc = await loadReceipt(c.env, c.req.param('id'), t.organization_id, t.user_id);
  if (!rc) throw notFound('Receipt not found');
  return c.json({ data: rc });
});
r.post('/payments/:id/receipt-link', async (c) => {
  const t = await tenantOf(c);
  if (!(await loadReceipt(c.env, c.req.param('id'), t.organization_id, t.user_id))) throw notFound('Receipt not found');
  const token = await signReceiptToken(c.env, c.req.param('id'), t.organization_id);
  const base = (c.env.PUBLIC_URL ?? new URL(c.req.url).origin).replace(/\/$/, '');
  return c.json({ data: { url: `${base}/api/receipts/${token}`, expiresInSeconds: 900 } });
});

// ---- maintenance ----
r.get('/maintenance', async (c) => {
  const t = await tenantOf(c);
  const { results } = await c.env.DB.prepare(`${MAINT_SELECT} WHERE m.tenant_id = ? ORDER BY m.created_at DESC LIMIT 100`).bind(t.id).all();
  return c.json({ data: results.map(maintenanceDto) });
});

r.post(
  '/maintenance',
  validate('json', z.object({
    title: z.string().trim().min(3).max(200), description: z.string().max(4000).optional(),
    category: z.enum(CATEGORIES).default('general'), priority: z.enum(['low', 'medium', 'high', 'emergency']).default('medium'),
    photos: z.array(z.string()).max(6).default([]),
  })),
  async (c) => {
    const t = await tenantOf(c);
    const b = c.req.valid('json');
    const lease: any = await activeLease(c, t.id);
    if (!lease) throw conflict('You need an active lease to log a maintenance request', 'no_active_lease');
    await assertOwnUploads(c.env, userOf(c), b.photos);
    const id = await createRequest(c.env, {
      orgId: t.organization_id, unitId: lease.unit_id, tenantId: t.id, title: b.title, description: b.description,
      category: b.category, priority: b.priority, photos: b.photos, createdBy: t.user_id,
    });
    const row: any = await c.env.DB.prepare(`${MAINT_SELECT} WHERE m.id = ?`).bind(id).first();
    await notifyStaff(c.env, t.organization_id, {
      type: 'maintenance', title: b.priority === 'emergency' ? 'EMERGENCY maintenance request' : 'New maintenance request',
      body: `${row.property_name} ${row.unit_number}: ${b.title}`, data: { requestId: id }, sms: b.priority === 'emergency',
    });
    return c.json({ data: maintenanceDto(row) }, 201);
  },
);

r.get('/maintenance/:id', async (c) => {
  const t = await tenantOf(c);
  const m: any = await c.env.DB.prepare(`${MAINT_SELECT} WHERE m.id = ? AND m.tenant_id = ?`).bind(c.req.param('id'), t.id).first();
  if (!m) throw notFound('Request not found');
  const { results } = await c.env.DB.prepare(
    `SELECT e.*, u.full_name AS actor_name FROM maintenance_events e LEFT JOIN users u ON u.id = e.actor_id WHERE e.request_id = ? ORDER BY e.created_at, e.rowid`,
  ).bind(m.id).all<any>();
  return c.json({ data: { ...maintenanceDto(m), events: results.map((e) => ({ id: e.id, fromStatus: e.from_status, toStatus: e.to_status, note: e.note, actorName: e.actor_name, createdAt: e.created_at })) } });
});

// POST /api/tenant/maintenance/:id/rate — once the job is completed
r.post('/maintenance/:id/rate', validate('json', z.object({ rating: z.number().int().min(1).max(5) })), async (c) => {
  const t = await tenantOf(c);
  const res = await c.env.DB.prepare(`UPDATE maintenance_requests SET rating = ?, updated_at = ? WHERE id = ? AND tenant_id = ? AND status = 'completed'`)
    .bind(c.req.valid('json').rating, new Date().toISOString(), c.req.param('id'), t.id).run();
  if (!res.meta.changes) throw conflict('Only your completed requests can be rated', 'not_rateable');
  const m = await c.env.DB.prepare(`${MAINT_SELECT} WHERE m.id = ?`).bind(c.req.param('id')).first();
  return c.json({ data: maintenanceDto(m) });
});

// ---- documents ----
r.get('/documents', async (c) => {
  const t = await tenantOf(c);
  const { results } = await c.env.DB.prepare(
    `SELECT d.*, NULL AS tenant_name FROM documents d WHERE d.tenant_id = ? AND d.organization_id = ? ORDER BY d.created_at DESC LIMIT 100`,
  ).bind(t.id, t.organization_id).all();
  return c.json({ data: results.map(documentDto) });
});

r.post(
  '/documents',
  validate('json', z.object({ key: z.string().min(10), name: z.string().trim().min(1).max(200), relatedType: z.enum(['id', 'other']).default('id') })),
  async (c) => {
    const t = await tenantOf(c);
    const b = c.req.valid('json');
    const id = await createDocument(c.env, { orgId: t.organization_id, user: userOf(c), key: b.key, name: b.name, relatedType: b.relatedType, tenantId: t.id });
    const row = await c.env.DB.prepare('SELECT d.*, NULL AS tenant_name FROM documents d WHERE d.id = ?').bind(id).first();
    return c.json({ data: documentDto(row) }, 201);
  },
);

// GET /api/tenant/announcements
r.get('/announcements', async (c) => {
  const t = await tenantOf(c);
  const lease: any = await activeLease(c, t.id);
  const { results } = await c.env.DB.prepare(`${ANNOUNCEMENT_SELECT} WHERE a.organization_id = ? AND (a.property_id IS NULL OR a.property_id = ?) ORDER BY a.created_at DESC LIMIT 50`)
    .bind(t.organization_id, lease?.property_id ?? null).all();
  return c.json({ data: results.map(announcementDto) });
});

export default r;
