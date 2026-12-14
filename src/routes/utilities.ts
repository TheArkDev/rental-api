// Utility settings (water rate, reading day, electricity & water deposit %), meter readings and water bills.
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../types';
import { validate } from '../lib/validate';
import { badRequest, notFound } from '../lib/errors';
import { audit } from '../lib/audit';
import { staffGuard, fullStaffGuard, ownerGuard, orgOf } from '../lib/ctx';
import { kes } from '../lib/money';
import { getUtilitySettings, submitWaterReading, utilityDto, waterBillDto, lastReading } from '../lib/utilities';
import { isoMonth } from '../lib/dates';

const r = new Hono<AppEnv>();

const settingsBody = z.object({
  waterRate: kes,                                         // KES per unit (m3)
  waterFixedCharge: kes.default(0),                       // KES added to every water bill
  waterReadingDay: z.number().int().min(1).max(28).default(25),
  waterDueDays: z.number().int().min(0).max(60).default(7),
  utilityDepositPercent: z.number().int().min(0).max(100).default(10),
});

// GET /api/utilities/settings?propertyId= — the property's own settings, or the organization default
r.get('/settings', staffGuard, validate('query', z.object({ propertyId: z.string().optional() })), async (c) => {
  const pid = c.req.valid('query').propertyId ?? null;
  return c.json({ data: utilityDto(await getUtilitySettings(c.env, orgOf(c), pid)) });
});

// PUT /api/utilities/settings?propertyId= — landlord only. Without propertyId this is the organization default.
r.put('/settings', ownerGuard, validate('query', z.object({ propertyId: z.string().optional() })), validate('json', settingsBody), async (c) => {
  const pid = c.req.valid('query').propertyId ?? null;
  const b = c.req.valid('json');
  if (pid && !(await c.env.DB.prepare('SELECT 1 FROM properties WHERE id = ? AND organization_id = ?').bind(pid, orgOf(c)).first())) throw notFound('Property not found');
  const where = pid ? 'property_id = ?' : 'property_id IS NULL';
  const args = pid ? [orgOf(c), pid] : [orgOf(c)];
  const ex = await c.env.DB.prepare(`SELECT id FROM utility_settings WHERE organization_id = ? AND ${where}`).bind(...args).first<{ id: string }>();
  const now = new Date().toISOString();
  if (ex) {
    await c.env.DB.prepare('UPDATE utility_settings SET water_rate = ?, water_fixed_charge = ?, water_reading_day = ?, water_due_days = ?, utility_deposit_percent = ?, updated_at = ? WHERE id = ?')
      .bind(b.waterRate, b.waterFixedCharge, b.waterReadingDay, b.waterDueDays, b.utilityDepositPercent, now, ex.id).run();
  } else {
    await c.env.DB.prepare('INSERT INTO utility_settings (id, organization_id, property_id, water_rate, water_fixed_charge, water_reading_day, water_due_days, utility_deposit_percent) VALUES (?,?,?,?,?,?,?,?)')
      .bind(crypto.randomUUID(), orgOf(c), pid, b.waterRate, b.waterFixedCharge, b.waterReadingDay, b.waterDueDays, b.utilityDepositPercent).run();
  }
  await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'utility_settings.update', entityType: 'organization', entityId: pid ?? orgOf(c), after: b });
  return c.json({ data: utilityDto(await getUtilitySettings(c.env, orgOf(c), pid)) });
});

// GET /api/utilities/water-bills?period=YYYY-MM&status=&propertyId= — who has been asked, who has submitted, who is billed
r.get('/water-bills', staffGuard, validate('query', z.object({
  period: isoMonth.optional(), status: z.enum(['awaiting_reading', 'billed', 'baseline']).optional(), propertyId: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100), offset: z.coerce.number().int().min(0).default(0),
})), async (c) => {
  const q = c.req.valid('query');
  const { results } = await c.env.DB.prepare(
    `SELECT b.*, un.unit_number, p.name AS property_name, tu.full_name AS tenant_name
     FROM water_bills b JOIN units un ON un.id = b.unit_id JOIN properties p ON p.id = un.property_id
     JOIN leases l ON l.id = b.lease_id JOIN tenants t ON t.id = l.tenant_id LEFT JOIN users tu ON tu.id = t.user_id
     WHERE b.organization_id = ? AND (? IS NULL OR b.period = ?) AND (? IS NULL OR b.status = ?) AND (? IS NULL OR p.id = ?)
     ORDER BY b.period DESC, p.name, un.unit_number LIMIT ? OFFSET ?`,
  ).bind(orgOf(c), q.period ?? null, q.period ?? null, q.status ?? null, q.status ?? null, q.propertyId ?? null, q.propertyId ?? null, q.limit, q.offset).all<any>();
  return c.json({ data: results.map(waterBillDto) });
});

// POST /api/utilities/water-readings { leaseId, reading } — staff enters the reading when the tenant cannot
r.post('/water-readings', fullStaffGuard, validate('json', z.object({ leaseId: z.string().min(1), reading: z.number().min(0).max(100_000_000), photoKey: z.string().optional() })), async (c) => {
  const b = c.req.valid('json');
  const out = await submitWaterReading(c.env, { orgId: orgOf(c), leaseId: b.leaseId, reading: b.reading, photoKey: b.photoKey, source: 'staff', by: c.get('user').id });
  await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'water.reading', entityType: 'lease', entityId: b.leaseId, after: { reading: b.reading } });
  return c.json({ data: out }, 201);
});

// GET /api/utilities/readings?unitId=&type= — meter history of a unit
r.get('/readings', staffGuard, validate('query', z.object({ unitId: z.string().min(1), type: z.enum(['water', 'electricity']).default('water') })), async (c) => {
  const q = c.req.valid('query');
  if (!(await c.env.DB.prepare('SELECT 1 FROM units u JOIN properties p ON p.id = u.property_id WHERE u.id = ? AND p.organization_id = ?').bind(q.unitId, orgOf(c)).first())) throw notFound('Unit not found');
  const { results } = await c.env.DB.prepare('SELECT * FROM meter_readings WHERE unit_id = ? AND meter_type = ? ORDER BY reading_date DESC, created_at DESC LIMIT 60').bind(q.unitId, q.type).all<any>();
  const last = await lastReading(c.env, q.unitId, q.type);
  return c.json({ data: results.map((x) => ({ id: x.id, meterNo: x.meter_no, reading: x.reading, date: x.reading_date, source: x.source, photoKey: x.photo_key })), latest: last?.reading ?? null });
});

export default r;
