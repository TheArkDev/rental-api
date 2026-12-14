import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../types';
import { validate } from '../lib/validate';
import { badRequest, conflict, notFound } from '../lib/errors';
import { audit } from '../lib/audit';
import { buildSet, isUnique, nowIso } from '../lib/sql';
import { staffGuard, orgOf } from '../lib/ctx';
import { getUnitInOrg, insertUnit, unitDto, unitInput } from '../lib/units';
import { toKes } from '../lib/money';
import { leaseDto } from './leases';

const r = new Hono<AppEnv>();
r.use('*', staffGuard);

// GET /api/units?propertyId=&status=
r.get(
  '/',
  validate('query', z.object({
    propertyId: z.string().optional(),
    status: z.enum(['vacant', 'occupied', 'maintenance', 'reserved']).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(100),
    offset: z.coerce.number().int().min(0).default(0),
  })),
  async (c) => {
    const q = c.req.valid('query');
    const { results } = await c.env.DB.prepare(
      `SELECT u.*, p.name AS property_name FROM units u JOIN properties p ON p.id = u.property_id
       WHERE p.organization_id = ? AND p.is_active = 1
         AND (? IS NULL OR u.property_id = ?) AND (? IS NULL OR u.status = ?)
       ORDER BY p.name, u.unit_number LIMIT ? OFFSET ?`,
    ).bind(orgOf(c), q.propertyId ?? null, q.propertyId ?? null, q.status ?? null, q.status ?? null, q.limit, q.offset).all();
    return c.json({ data: results.map(unitDto) });
  },
);

// POST /api/units
r.post(
  '/',
  validate('json', unitInput.extend({ propertyId: z.string().min(1) })),
  async (c) => {
    const { propertyId, ...u } = c.req.valid('json');
    const p = await c.env.DB.prepare('SELECT id FROM properties WHERE id = ? AND organization_id = ? AND is_active = 1')
      .bind(propertyId, orgOf(c)).first();
    if (!p) throw notFound('Property not found');
    try {
      const stmt = insertUnit(c.env.DB, propertyId, u);
      await stmt.run();
    } catch (e) {
      if (isUnique(e)) throw conflict('Unit number already exists in this property', 'duplicate_unit');
      throw e;
    }
    const created = await c.env.DB.prepare(
      `SELECT u.*, p.name AS property_name FROM units u JOIN properties p ON p.id = u.property_id
       WHERE u.property_id = ? AND u.unit_number = ?`,
    ).bind(propertyId, u.unitNumber).first();
    await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'unit.create', entityType: 'unit', entityId: (created as any).id });
    return c.json({ data: unitDto(created) }, 201);
  },
);

// GET /api/units/:id
r.get('/:id', async (c) => {
  const u = await getUnitInOrg(c.env.DB, c.req.param('id'), orgOf(c));
  if (!u) throw notFound('Unit not found');
  return c.json({ data: unitDto(u) });
});

// PATCH /api/units/:id — 'occupied' can only be set by activating a lease
r.patch(
  '/:id',
  validate('json', unitInput.partial().extend({ status: z.enum(['vacant', 'maintenance', 'reserved']).optional() })),
  async (c) => {
    const id = c.req.param('id');
    const u = await getUnitInOrg(c.env.DB, id, orgOf(c));
    if (!u) throw notFound('Unit not found');
    const b = c.req.valid('json');

    if (b.status) {
      const active = await c.env.DB.prepare("SELECT 1 FROM leases WHERE unit_id = ? AND status = 'active'").bind(id).first();
      if (active) throw conflict('Unit has an active lease; terminate it first', 'has_active_lease');
    }
    const set = buildSet({
      unit_number: b.unitNumber, floor: b.floor, bedrooms: b.bedrooms, bathrooms: b.bathrooms,
      size_sqm: b.sizeSqm, rent_amount: b.rentAmount, deposit_amount: b.depositAmount,
      amenities: b.amenities ? JSON.stringify(b.amenities) : undefined, notes: b.notes,
      water_meter_no: b.waterMeterNo === undefined ? undefined : (b.waterMeterNo || null),
      electricity_meter_no: b.electricityMeterNo === undefined ? undefined : (b.electricityMeterNo || null),
      status: b.status, updated_at: nowIso(),
    });
    try {
      await c.env.DB.prepare(`UPDATE units SET ${set!.sql} WHERE id = ?`).bind(...set!.values, id).run();
    } catch (e) {
      if (isUnique(e)) throw conflict('Unit number already exists in this property', 'duplicate_unit');
      throw e;
    }
    await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'unit.update', entityType: 'unit', entityId: id, before: { rent: toKes(u.rent_amount), status: u.status }, after: b });
    return c.json({ data: unitDto(await getUnitInOrg(c.env.DB, id, orgOf(c))) });
  },
);

// DELETE /api/units/:id — only if it never had a lease
r.delete('/:id', async (c) => {
  const id = c.req.param('id');
  if (!(await getUnitInOrg(c.env.DB, id, orgOf(c)))) throw notFound('Unit not found');
  const used = await c.env.DB.prepare('SELECT 1 FROM leases WHERE unit_id = ? LIMIT 1').bind(id).first();
  if (used) throw conflict('Unit has lease history and cannot be deleted', 'has_history');
  await c.env.DB.prepare('DELETE FROM units WHERE id = ?').bind(id).run();
  await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'unit.delete', entityType: 'unit', entityId: id });
  return c.json({ data: { ok: true } });
});

// GET /api/units/:id/lease — current active lease
r.get('/:id/lease', async (c) => {
  const id = c.req.param('id');
  if (!(await getUnitInOrg(c.env.DB, id, orgOf(c)))) throw notFound('Unit not found');
  const l = await c.env.DB.prepare("SELECT * FROM leases WHERE unit_id = ? AND status = 'active'").bind(id).first();
  return c.json({ data: l ? leaseDto(l) : null });
});

// GET /api/units/:id/history — every lease this unit has had, newest first
r.get('/:id/history', async (c) => {
  const id = c.req.param('id');
  if (!(await getUnitInOrg(c.env.DB, id, orgOf(c)))) throw notFound('Unit not found');
  const { results } = await c.env.DB.prepare(
    `SELECT l.*, u.full_name AS tenant_name FROM leases l
     JOIN tenants t ON t.id = l.tenant_id LEFT JOIN users u ON u.id = t.user_id
     WHERE l.unit_id = ? AND l.status != 'draft' ORDER BY l.start_date DESC`,
  ).bind(id).all<any>();
  return c.json({ data: results.map((l) => ({ ...leaseDto(l), tenantName: l.tenant_name })) });
});

export default r;
