import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../types';
import { validate } from '../lib/validate';
import { badRequest, conflict, notFound, unprocessable } from '../lib/errors';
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
import { buildAgreement, onboardingDto } from '../lib/agreement';
import { getUtilitySettings, insertReading, lastReading, submitWaterReading, utilityDto, waterBillDto } from '../lib/utilities';
import { giveNotice, addMonths } from '../lib/notice';
import { clearanceDto, settlement } from '../lib/clearance';
import { isoDate } from '../lib/dates';

const r = new Hono<AppEnv>();
r.use('*', tenantGuard);

const OPEN_INV = `i.status IN ('pending','partial','overdue') AND i.amount_paid < i.total_amount`;

async function activeLease(c: any, tenantId: string) {
  return c.env.DB.prepare(
    `SELECT l.*, un.unit_number, un.bedrooms, un.bathrooms, un.id AS uid, un.water_meter_no, un.electricity_meter_no, p.id AS property_id, p.name AS property_name, p.address
     FROM leases l JOIN units un ON un.id = l.unit_id JOIN properties p ON p.id = un.property_id
     WHERE l.tenant_id = ? AND l.status = 'active' ORDER BY l.start_date DESC LIMIT 1`,
  ).bind(tenantId).first();
}

const leaseView = (l: any) => l && ({
  ...leaseDto(l), unitNumber: l.unit_number, bedrooms: l.bedrooms, bathrooms: l.bathrooms, propertyName: l.property_name, address: l.address,
  waterMeterNo: l.water_meter_no ?? null, electricityMeterNo: l.electricity_meter_no ?? null,   // the tenant sees both meter numbers
});

/** The lease the tenant is dealing with: the active one, else the newest draft they have been invited to sign. */
const currentLease = (c: any, tenantId: string) => c.env.DB.prepare(
  `SELECT l.*, un.unit_number, un.water_meter_no, un.electricity_meter_no, un.property_id
   FROM leases l JOIN units un ON un.id = l.unit_id WHERE l.tenant_id = ? AND l.status IN ('draft','active')
   ORDER BY (l.status = 'active') DESC, l.start_date DESC LIMIT 1`,
).bind(tenantId).first();

async function onboardingState(c: any, tenantId: string) {
  const l: any = await currentLease(c, tenantId);
  if (!l) return { required: false, status: null, leaseId: null };
  const o: any = await c.env.DB.prepare('SELECT status, review_note FROM lease_onboarding WHERE lease_id = ?').bind(l.id).first();
  const status = o?.status ?? 'pending';
  return { required: status === 'pending' || status === 'changes_requested', status, leaseId: l.id, reviewNote: o?.review_note ?? null };
}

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
      onboarding: await onboardingState(c, t.id),
      announcements: (ann!.results as any[]).map(announcementDto),
    },
  });
});

// GET /api/tenant/lease
r.get('/lease', async (c) => {
  const t = await tenantOf(c);
  const l: any = await activeLease(c, t.id);
  return c.json({ data: { ...leaseView(l), documentUrl: l?.document_key ? `/api/files/${l.document_key}` : null, earliestVacateDate: l ? addMonths(today(), 1) : null } });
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

// ---- lease agreement + first-login onboarding ----
// GET /api/tenant/lease-agreement — everything the tenant is agreeing to, before and after signing
r.get('/lease-agreement', async (c) => {
  const t = await tenantOf(c);
  const l: any = await currentLease(c, t.id);
  if (!l) throw notFound('You do not have a lease yet');
  return c.json({ data: await buildAgreement(c.env, l.id, t.organization_id) });
});

// GET /api/tenant/onboarding — { required } is true on the first login (and again if the landlord asks for changes)
r.get('/onboarding', async (c) => {
  const t = await tenantOf(c);
  const st = await onboardingState(c, t.id);
  const o = st.leaseId ? await c.env.DB.prepare('SELECT * FROM lease_onboarding WHERE lease_id = ?').bind(st.leaseId).first() : null;
  return c.json({ data: { ...st, submission: onboardingDto(o) } });
});

const keyList = z.array(z.string().min(10)).max(6).default([]);
// POST /api/tenant/onboarding — upload keys come from POST /api/files
r.post(
  '/onboarding',
  validate('json', z.object({
    agreed: z.literal(true, { errorMap: () => ({ message: 'You must accept the lease agreement' }) }),
    signedPaperKey: z.string().min(10),
    idKeys: z.array(z.string().min(10)).min(1).max(4),
    noDefects: z.boolean().default(false),
    conditionItems: z.array(z.object({ item: z.string().trim().min(2).max(120), description: z.string().trim().max(500).optional(), photoKeys: keyList })).max(40).default([]),
    waterReading: z.number().min(0).max(100_000_000).optional(), waterPhotoKey: z.string().min(10).optional(),
    electricityReading: z.number().min(0).max(100_000_000).optional(), electricityPhotoKey: z.string().min(10).optional(),
  }).refine((b) => b.noDefects || b.conditionItems.length > 0, { message: 'List what is broken or tick that everything is in good condition', path: ['conditionItems'] })),
  async (c) => {
    const t = await tenantOf(c);
    const b = c.req.valid('json');
    const l: any = await currentLease(c, t.id);
    if (!l) throw notFound('You do not have a lease yet');
    const existing: any = await c.env.DB.prepare('SELECT * FROM lease_onboarding WHERE lease_id = ?').bind(l.id).first();
    if (existing && (existing.status === 'submitted' || existing.status === 'approved')) throw conflict('Your documents were already submitted', 'already_submitted');
    if (l.water_meter_no && b.waterReading == null) throw badRequest('Enter the water meter reading as it is today', 'reading_required');
    const photoKeys = b.conditionItems.flatMap((i) => i.photoKeys);
    const all = [b.signedPaperKey, ...b.idKeys, ...photoKeys, ...(b.waterPhotoKey ? [b.waterPhotoKey] : []), ...(b.electricityPhotoKey ? [b.electricityPhotoKey] : [])];
    await assertOwnUploads(c.env, userOf(c), all);
    if (b.waterReading != null) {
      const prev = await lastReading(c.env, l.unit_id, 'water');
      if (prev && b.waterReading < prev.reading) throw unprocessable(`The reading cannot be lower than the last one on record (${prev.reading}). Check the meter and try again.`, 'reading_lower');
    }
    const now = new Date().toISOString();
    const stmts = [
      c.env.DB.prepare('DELETE FROM meter_readings WHERE lease_id = ? AND source = ?').bind(l.id, 'move_in'),   // a re-submission replaces the earlier move-in readings
      existing
        ? c.env.DB.prepare(`UPDATE lease_onboarding SET status = 'submitted', agreed_at = ?, signed_paper_key = ?, id_keys = ?, no_defects = ?, condition_items = ?, water_reading = ?, water_photo_key = ?, electricity_reading = ?, electricity_photo_key = ?, submitted_at = ?, updated_at = ? WHERE lease_id = ?`)
            .bind(now, b.signedPaperKey, JSON.stringify(b.idKeys), b.noDefects ? 1 : 0, JSON.stringify(b.conditionItems), b.waterReading ?? null, b.waterPhotoKey ?? null, b.electricityReading ?? null, b.electricityPhotoKey ?? null, now, now, l.id)
        : c.env.DB.prepare(`INSERT INTO lease_onboarding (id, organization_id, lease_id, tenant_id, status, agreed_at, signed_paper_key, id_keys, no_defects, condition_items, water_reading, water_photo_key, electricity_reading, electricity_photo_key, submitted_at) VALUES (?,?,?,?, 'submitted', ?,?,?,?,?,?,?,?,?,?)`)
            .bind(crypto.randomUUID(), t.organization_id, l.id, t.id, now, b.signedPaperKey, JSON.stringify(b.idKeys), b.noDefects ? 1 : 0, JSON.stringify(b.conditionItems), b.waterReading ?? null, b.waterPhotoKey ?? null, b.electricityReading ?? null, b.electricityPhotoKey ?? null, now),
    ];
    const date = today();
    if (b.waterReading != null) stmts.push(insertReading(c.env, { orgId: t.organization_id, unitId: l.unit_id, leaseId: l.id, type: 'water', meterNo: l.water_meter_no, reading: b.waterReading, date, photoKey: b.waterPhotoKey, source: 'move_in', by: t.user_id }));
    if (b.electricityReading != null) stmts.push(insertReading(c.env, { orgId: t.organization_id, unitId: l.unit_id, leaseId: l.id, type: 'electricity', meterNo: l.electricity_meter_no, reading: b.electricityReading, date, photoKey: b.electricityPhotoKey, source: 'move_in', by: t.user_id }));
    await c.env.DB.batch(stmts);
    // file them with the tenant's documents so staff find them in one place
    const u = userOf(c);
    await createDocument(c.env, { orgId: t.organization_id, user: u, key: b.signedPaperKey, name: 'Signed lease (paper)', relatedType: 'lease', relatedId: l.id, tenantId: t.id });
    for (const [i, k] of b.idKeys.entries()) await createDocument(c.env, { orgId: t.organization_id, user: u, key: k, name: `National ID copy ${i + 1}`, relatedType: 'id', tenantId: t.id });
    for (const it of b.conditionItems) for (const k of it.photoKeys) await createDocument(c.env, { orgId: t.organization_id, user: u, key: k, name: `Condition: ${it.item}`, relatedType: 'inspection', relatedId: l.id, tenantId: t.id });
    await notifyStaff(c.env, t.organization_id, { type: 'onboarding', title: 'Move-in documents submitted', body: `A tenant submitted the signed lease, ID and condition report for unit ${l.unit_number}.`, data: { leaseId: l.id } });
    return c.json({ data: { ...(await onboardingState(c, t.id)), submission: onboardingDto(await c.env.DB.prepare('SELECT * FROM lease_onboarding WHERE lease_id = ?').bind(l.id).first()) } }, 201);
  },
);

// ---- water bill: record the meter reading ----
// GET /api/tenant/water
r.get('/water', async (c) => {
  const t = await tenantOf(c);
  const l: any = await activeLease(c, t.id);
  if (!l) return c.json({ data: null });
  const [s, last, { results }] = await Promise.all([
    getUtilitySettings(c.env, t.organization_id, l.property_id),
    lastReading(c.env, l.unit_id, 'water'),
    c.env.DB.prepare('SELECT * FROM water_bills WHERE lease_id = ? ORDER BY period DESC LIMIT 12').bind(l.id).all<any>(),
  ]);
  const bills = results.map(waterBillDto);
  return c.json({ data: {
    meterNo: l.water_meter_no ?? null, settings: utilityDto(s), lastReading: last?.reading ?? null, lastReadingDate: last?.reading_date ?? null,
    awaitingReading: bills.find((b) => b.status === 'awaiting_reading') ?? null, canRecord: !!l.water_meter_no, bills,
  } });
});

// POST /api/tenant/water/readings { reading, photoKey? }
r.post('/water/readings', validate('json', z.object({ reading: z.number().min(0).max(100_000_000), photoKey: z.string().min(10).optional() })), async (c) => {
  const t = await tenantOf(c);
  const b = c.req.valid('json');
  const l: any = await activeLease(c, t.id);
  if (!l) throw conflict('You need an active lease to record a reading', 'no_active_lease');
  if (!l.water_meter_no) throw conflict('No water meter number is set for your unit. Ask your landlord.', 'no_meter');
  if (b.photoKey) await assertOwnUploads(c.env, userOf(c), [b.photoKey]);
  return c.json({ data: await submitWaterReading(c.env, { orgId: t.organization_id, leaseId: l.id, reading: b.reading, photoKey: b.photoKey, source: 'tenant', by: t.user_id }) }, 201);
});

// ---- ending the lease ----
// POST /api/tenant/lease/notice { vacateDate, reason? } — at least one month from today
r.post('/lease/notice', validate('json', z.object({ vacateDate: isoDate, reason: z.string().trim().max(500).optional() })), async (c) => {
  const t = await tenantOf(c);
  const b = c.req.valid('json');
  const l: any = await activeLease(c, t.id);
  if (!l) throw conflict('You do not have an active lease', 'no_active_lease');
  const res = await giveNotice(c.env, { orgId: t.organization_id, leaseId: l.id, vacateDate: b.vacateDate, reason: b.reason, enforceMinNotice: true, byUserId: t.user_id, byTenant: true });
  return c.json({ data: res }, 201);
});

// GET /api/tenant/clearance — status of the move-out check and deposit refund
r.get('/clearance', async (c) => {
  const t = await tenantOf(c);
  const l: any = await c.env.DB.prepare(`SELECT * FROM leases WHERE tenant_id = ? AND status IN ('active','terminated') ORDER BY start_date DESC LIMIT 1`).bind(t.id).first();
  if (!l) return c.json({ data: null });
  const x = await c.env.DB.prepare('SELECT * FROM lease_clearances WHERE lease_id = ?').bind(l.id).first();
  if (x) return c.json({ data: { stage: (x as any).status, ...clearanceDto(x) } });
  const s = await settlement(c.env, l, { damagesTotal: 0, finalWater: 0 });
  return c.json({ data: { stage: l.vacate_date ? 'awaiting_clearance' : 'none', vacateDate: l.vacate_date,
    expectedRefundBeforeDamages: toKes(s.refund), securityDepositPaid: toKes(s.securityPaid), utilityDepositPaid: toKes(s.utilityPaid), outstanding: toKes(s.outstanding) } });
});

export default r;
