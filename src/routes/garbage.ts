// The garbage collector for a property: who, which days, what it costs, how to pay. Shown in the lease; billed monthly.
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../types';
import { validate } from '../lib/validate';
import { notFound } from '../lib/errors';
import { audit } from '../lib/audit';
import { staffGuard, orgOf } from '../lib/ctx';
import { kes, ceilKes } from '../lib/money';
import { normalizeKePhone } from '../lib/phone';
import { GARBAGE_PAYMENT_METHODS, WEEKDAYS, garbageDto } from '../lib/garbage';

const r = new Hono<AppEnv>();
r.use('*', staffGuard);

const body = z.object({
  providerName: z.string().trim().min(2).max(120),
  providerPhone: z.string().transform((v, ctx) => { const p = normalizeKePhone(v); if (!p) ctx.addIssue({ code: 'custom', message: 'Invalid Kenyan phone number' }); return p as string; }).optional(),
  collectionDays: z.array(z.enum(WEEKDAYS)).min(1).max(7),
  collectionTime: z.string().max(40).optional(),
  fee: kes,                                                   // KES per month
  billingMode: z.enum(['platform', 'direct']).default('platform'),   // platform: landlord bills it in the app; direct: tenant pays the collector
  paymentMethod: z.enum(GARBAGE_PAYMENT_METHODS).default('mpesa'),
  paymentDetails: z.string().max(300).optional(),
  notes: z.string().max(500).optional(),
});

const own = (c: any, pid: string) => c.env.DB.prepare('SELECT id FROM properties WHERE id = ? AND organization_id = ? AND is_active = 1').bind(pid, orgOf(c)).first();

// GET /api/garbage/:propertyId
r.get('/:propertyId', async (c) => {
  if (!(await own(c, c.req.param('propertyId')))) throw notFound('Property not found');
  return c.json({ data: garbageDto(await c.env.DB.prepare('SELECT * FROM garbage_services WHERE property_id = ?').bind(c.req.param('propertyId')).first()) ?? null });
});

// PUT /api/garbage/:propertyId — create or replace
r.put('/:propertyId', validate('json', body), async (c) => {
  const pid = c.req.param('propertyId');
  if (!(await own(c, pid))) throw notFound('Property not found');
  const b = c.req.valid('json');
  const now = new Date().toISOString();
  const vals = [b.providerName, b.providerPhone ?? null, JSON.stringify(b.collectionDays), b.collectionTime ?? null, ceilKes(b.fee), b.billingMode, b.paymentMethod, b.paymentDetails ?? null, b.notes ?? null];
  const ex = await c.env.DB.prepare('SELECT id FROM garbage_services WHERE property_id = ?').bind(pid).first<{ id: string }>();
  if (ex) {
    await c.env.DB.prepare('UPDATE garbage_services SET provider_name = ?, provider_phone = ?, collection_days = ?, collection_time = ?, fee = ?, billing_mode = ?, payment_method = ?, payment_details = ?, notes = ?, is_active = 1, updated_at = ? WHERE id = ?')
      .bind(...vals, now, ex.id).run();
  } else {
    await c.env.DB.prepare('INSERT INTO garbage_services (id, organization_id, property_id, provider_name, provider_phone, collection_days, collection_time, fee, billing_mode, payment_method, payment_details, notes) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
      .bind(crypto.randomUUID(), orgOf(c), pid, ...vals).run();
  }
  await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'garbage.update', entityType: 'property', entityId: pid, after: b });
  return c.json({ data: garbageDto(await c.env.DB.prepare('SELECT * FROM garbage_services WHERE property_id = ?').bind(pid).first()) });
});

// DELETE /api/garbage/:propertyId — stops future garbage bills (past bills and receipts stay)
r.delete('/:propertyId', async (c) => {
  if (!(await own(c, c.req.param('propertyId')))) throw notFound('Property not found');
  await c.env.DB.prepare('UPDATE garbage_services SET is_active = 0, updated_at = ? WHERE property_id = ?').bind(new Date().toISOString(), c.req.param('propertyId')).run();
  await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'garbage.remove', entityType: 'property', entityId: c.req.param('propertyId') });
  return c.json({ data: { ok: true } });
});

export default r;
