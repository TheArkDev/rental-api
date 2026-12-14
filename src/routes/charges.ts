// Other charges a landlord has on a property (security guard, parking, service charge...). Copied onto each new lease.
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../types';
import { validate } from '../lib/validate';
import { notFound } from '../lib/errors';
import { audit } from '../lib/audit';
import { staffGuard, orgOf } from '../lib/ctx';
import { ceilKes, kesPositive } from '../lib/money';
import { chargeDto } from '../lib/agreement';

const r = new Hono<AppEnv>();
r.use('*', staffGuard);

const body = z.object({
  propertyId: z.string().min(1),
  unitId: z.string().optional(),                              // omit = every unit of the property
  name: z.string().trim().min(2).max(100),
  description: z.string().max(300).optional(),
  amount: kesPositive,
  frequency: z.enum(['one_time', 'monthly']).default('monthly'),
});

async function checkScope(c: any, propertyId: string, unitId?: string) {
  const p = await c.env.DB.prepare('SELECT id FROM properties WHERE id = ? AND organization_id = ? AND is_active = 1').bind(propertyId, orgOf(c)).first();
  if (!p) throw notFound('Property not found');
  if (unitId && !(await c.env.DB.prepare('SELECT 1 FROM units WHERE id = ? AND property_id = ?').bind(unitId, propertyId).first())) throw notFound('Unit not found in this property');
}

// GET /api/charges?propertyId=
r.get('/', validate('query', z.object({ propertyId: z.string().optional() })), async (c) => {
  const pid = c.req.valid('query').propertyId ?? null;
  const { results } = await c.env.DB.prepare(
    `SELECT * FROM rental_charges WHERE organization_id = ? AND (? IS NULL OR property_id = ?) ORDER BY property_id, name`,
  ).bind(orgOf(c), pid, pid).all<any>();
  return c.json({ data: results.map(chargeDto) });
});

// POST /api/charges — applies to leases drafted from now on (existing leases keep what the tenant agreed to)
r.post('/', validate('json', body), async (c) => {
  const b = c.req.valid('json');
  await checkScope(c, b.propertyId, b.unitId);
  const id = crypto.randomUUID();
  await c.env.DB.prepare('INSERT INTO rental_charges (id, organization_id, property_id, unit_id, name, description, amount, frequency) VALUES (?,?,?,?,?,?,?,?)')
    .bind(id, orgOf(c), b.propertyId, b.unitId ?? null, b.name, b.description ?? null, ceilKes(b.amount), b.frequency).run();
  await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'charge.create', entityType: 'charge', entityId: id, after: b });
  return c.json({ data: chargeDto(await c.env.DB.prepare('SELECT * FROM rental_charges WHERE id = ?').bind(id).first()) }, 201);
});

// PATCH /api/charges/:id
r.patch('/:id', validate('json', z.object({ name: z.string().trim().min(2).max(100), description: z.string().max(300).nullable(), amount: kesPositive, frequency: z.enum(['one_time', 'monthly']), isActive: z.boolean() }).partial()), async (c) => {
  const id = c.req.param('id');
  const ex = await c.env.DB.prepare('SELECT * FROM rental_charges WHERE id = ? AND organization_id = ?').bind(id, orgOf(c)).first<any>();
  if (!ex) throw notFound('Charge not found');
  const b = c.req.valid('json');
  await c.env.DB.prepare('UPDATE rental_charges SET name = ?, description = ?, amount = ?, frequency = ?, is_active = ? WHERE id = ?')
    .bind(b.name ?? ex.name, b.description === undefined ? ex.description : b.description, b.amount !== undefined ? ceilKes(b.amount) : ex.amount, b.frequency ?? ex.frequency, b.isActive === undefined ? ex.is_active : (b.isActive ? 1 : 0), id).run();
  await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'charge.update', entityType: 'charge', entityId: id, after: b });
  return c.json({ data: chargeDto(await c.env.DB.prepare('SELECT * FROM rental_charges WHERE id = ?').bind(id).first()) });
});

// DELETE /api/charges/:id
r.delete('/:id', async (c) => {
  const res = await c.env.DB.prepare('DELETE FROM rental_charges WHERE id = ? AND organization_id = ?').bind(c.req.param('id'), orgOf(c)).run();
  if (!res.meta.changes) throw notFound('Charge not found');
  await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'charge.delete', entityType: 'charge', entityId: c.req.param('id') });
  return c.json({ data: { ok: true } });
});

export default r;
