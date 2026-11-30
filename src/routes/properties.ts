import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../types';
import { validate } from '../lib/validate';
import { conflict, notFound } from '../lib/errors';
import { audit } from '../lib/audit';
import { buildSet, nowIso, pageQuery } from '../lib/sql';
import { staffGuard, orgOf } from '../lib/ctx';
import { insertUnit, unitDto, unitInput } from '../lib/units';
import { toKes } from '../lib/money';

const r = new Hono<AppEnv>();
r.use('*', staffGuard);

const dto = (p: any) => ({
  id: p.id,
  name: p.name,
  address: p.address,
  city: p.city,
  county: p.county,
  propertyType: p.property_type,
  description: p.description,
  photos: JSON.parse(p.photos ?? '[]'),
  isActive: !!p.is_active,
  createdAt: p.created_at,
  ...(p.unit_count !== undefined && {
    unitCount: p.unit_count,
    occupiedCount: p.occupied_count,
  }),
});

const baseFields = {
  name: z.string().min(2).max(120),
  address: z.string().min(2).max(300),
  city: z.string().max(100).optional(),
  county: z.string().max(100).optional(),
  propertyType: z.string().max(50).optional(),
  description: z.string().max(2000).optional(),
};

const getProperty = (c: any, id: string) =>
  c.env.DB.prepare('SELECT * FROM properties WHERE id = ? AND organization_id = ? AND is_active = 1')
    .bind(id, orgOf(c)).first();

// GET /api/properties
r.get('/', validate('query', pageQuery()), async (c) => {
  const { limit, offset, q } = c.req.valid('query');
  const like = q ? `%${q}%` : null;
  const { results } = await c.env.DB.prepare(
    `SELECT p.*, COUNT(u.id) AS unit_count, COALESCE(SUM(u.status = 'occupied'), 0) AS occupied_count
     FROM properties p LEFT JOIN units u ON u.property_id = p.id
     WHERE p.organization_id = ? AND p.is_active = 1
       AND (? IS NULL OR p.name LIKE ? OR p.address LIKE ?)
     GROUP BY p.id ORDER BY p.created_at DESC LIMIT ? OFFSET ?`,
  ).bind(orgOf(c), like, like, like, limit, offset).all();
  return c.json({ data: results.map(dto), paging: { limit, offset } });
});

// POST /api/properties — optionally creates units in the same call (onboarding flow)
r.post(
  '/',
  validate('json', z.object({ ...baseFields, units: z.array(unitInput).max(200).default([]) })),
  async (c) => {
    const b = c.req.valid('json');
    const db = c.env.DB;
    const id = crypto.randomUUID();

    const numbers = b.units.map((u) => u.unitNumber);
    if (new Set(numbers).size !== numbers.length) throw conflict('Duplicate unit numbers in request');

    await db.batch([
      db.prepare(
        `INSERT INTO properties (id, organization_id, name, address, city, county, property_type, description, created_by)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      ).bind(id, orgOf(c), b.name, b.address, b.city ?? null, b.county ?? null, b.propertyType ?? null,
        b.description ?? null, c.get('user').id),
      ...b.units.map((u) => insertUnit(db, id, u)),
    ]);
    await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'property.create', entityType: 'property', entityId: id });
    return c.json({ data: dto(await getProperty(c, id)) }, 201);
  },
);

// GET /api/properties/:id
r.get('/:id', async (c) => {
  const p = await getProperty(c, c.req.param('id'));
  if (!p) throw notFound('Property not found');
  return c.json({ data: dto(p) });
});

// PATCH /api/properties/:id
r.patch(
  '/:id',
  validate('json', z.object(baseFields).partial()),
  async (c) => {
    const id = c.req.param('id');
    if (!(await getProperty(c, id))) throw notFound('Property not found');
    const b = c.req.valid('json');
    const set = buildSet({
      name: b.name, address: b.address, city: b.city, county: b.county,
      property_type: b.propertyType, description: b.description, updated_at: nowIso(),
    });
    await c.env.DB.prepare(`UPDATE properties SET ${set!.sql} WHERE id = ? AND organization_id = ?`)
      .bind(...set!.values, id, orgOf(c)).run();
    await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'property.update', entityType: 'property', entityId: id, after: b });
    return c.json({ data: dto(await getProperty(c, id)) });
  },
);

// DELETE /api/properties/:id — soft delete; blocked while leases are active
r.delete('/:id', async (c) => {
  const id = c.req.param('id');
  if (!(await getProperty(c, id))) throw notFound('Property not found');
  const active = await c.env.DB.prepare(
    `SELECT 1 FROM leases l JOIN units u ON u.id = l.unit_id WHERE u.property_id = ? AND l.status = 'active' LIMIT 1`,
  ).bind(id).first();
  if (active) throw conflict('Terminate active leases before deleting this property', 'has_active_leases');
  await c.env.DB.prepare('UPDATE properties SET is_active = 0, updated_at = ? WHERE id = ?').bind(nowIso(), id).run();
  await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'property.delete', entityType: 'property', entityId: id });
  return c.json({ data: { ok: true } });
});

// GET /api/properties/:id/units
r.get('/:id/units', async (c) => {
  const id = c.req.param('id');
  if (!(await getProperty(c, id))) throw notFound('Property not found');
  const { results } = await c.env.DB.prepare(
    `SELECT u.*, p.name AS property_name,
            t_u.full_name AS tenant_name, l.id AS lease_id, l.end_date AS lease_end
     FROM units u JOIN properties p ON p.id = u.property_id
     LEFT JOIN leases l ON l.unit_id = u.id AND l.status = 'active'
     LEFT JOIN tenants t ON t.id = l.tenant_id
     LEFT JOIN users t_u ON t_u.id = t.user_id
     WHERE u.property_id = ? ORDER BY u.unit_number`,
  ).bind(id).all<any>();
  return c.json({
    data: results.map((u) => ({ ...unitDto(u), tenantName: u.tenant_name, activeLeaseId: u.lease_id, leaseEnd: u.lease_end })),
  });
});

// GET /api/properties/:id/stats
r.get('/:id/stats', async (c) => {
  const id = c.req.param('id');
  if (!(await getProperty(c, id))) throw notFound('Property not found');
  const [byStatus, rent] = await c.env.DB.batch([
    c.env.DB.prepare('SELECT status, COUNT(*) AS n FROM units WHERE property_id = ? GROUP BY status').bind(id),
    c.env.DB.prepare(
      `SELECT COALESCE(SUM(l.rent_amount), 0) AS roll FROM leases l JOIN units u ON u.id = l.unit_id
       WHERE u.property_id = ? AND l.status = 'active'`,
    ).bind(id),
  ]);
  const counts: Record<string, number> = { vacant: 0, occupied: 0, maintenance: 0, reserved: 0 };
  for (const row of byStatus.results as any[]) counts[row.status] = row.n;
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  return c.json({
    data: {
      totalUnits: total,
      ...counts,
      occupancyRate: total ? Math.round((counts.occupied! / total) * 1000) / 10 : 0,
      monthlyRentRoll: toKes((rent!.results[0] as any).roll),
    },
  });
});

export default r;
