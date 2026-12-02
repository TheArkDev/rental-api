import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../types';
import { validate } from '../lib/validate';
import { badRequest, conflict, notFound } from '../lib/errors';
import { audit } from '../lib/audit';
import { addDays, isoDate, today } from '../lib/dates';
import { buildSet, isUnique, nowIso } from '../lib/sql';
import { staffGuard, orgOf } from '../lib/ctx';
import { getUnitInOrg } from '../lib/units';
import { kes, kesPositive, toKes } from '../lib/money';
import { generateInvoices } from '../lib/invoicing';
import { recordDeposit } from '../lib/payments';

export const leaseDto = (l: any) => ({
  id: l.id,
  unitId: l.unit_id,
  tenantId: l.tenant_id,
  startDate: l.start_date,
  endDate: l.end_date,
  rentAmount: toKes(l.rent_amount),
  depositAmount: toKes(l.deposit_amount),
  depositPaid: toKes(l.deposit_paid),
  paymentDay: l.payment_day,
  status: l.status,
  signedAt: l.signed_at,
  terminatedAt: l.terminated_at,
  terminationReason: l.termination_reason,
  terms: l.terms,
  createdAt: l.created_at,
});

const r = new Hono<AppEnv>();
r.use('*', staffGuard);

const getLease = (c: any, id: string) =>
  c.env.DB.prepare('SELECT * FROM leases WHERE id = ? AND organization_id = ?').bind(id, orgOf(c)).first();

// GET /api/leases?status=&unitId=&tenantId=&expiringInDays=
r.get(
  '/',
  validate('query', z.object({
    status: z.enum(['draft', 'active', 'expired', 'terminated', 'renewed']).optional(),
    unitId: z.string().optional(),
    tenantId: z.string().optional(),
    expiringInDays: z.coerce.number().int().min(1).max(365).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    offset: z.coerce.number().int().min(0).default(0),
  })),
  async (c) => {
    const q = c.req.valid('query');
    const expiryDate = q.expiringInDays ? addDays(today(), q.expiringInDays) : null;
    const { results } = await c.env.DB.prepare(
      `SELECT l.*, tu.full_name AS tenant_name, un.unit_number, p.name AS property_name
       FROM leases l
       JOIN tenants t ON t.id = l.tenant_id LEFT JOIN users tu ON tu.id = t.user_id
       JOIN units un ON un.id = l.unit_id JOIN properties p ON p.id = un.property_id
       WHERE l.organization_id = ?
         AND (? IS NULL OR l.status = ?) AND (? IS NULL OR l.unit_id = ?) AND (? IS NULL OR l.tenant_id = ?)
         AND (? IS NULL OR (l.status = 'active' AND l.end_date <= ?))
       ORDER BY l.end_date ASC LIMIT ? OFFSET ?`,
    ).bind(orgOf(c), q.status ?? null, q.status ?? null, q.unitId ?? null, q.unitId ?? null,
      q.tenantId ?? null, q.tenantId ?? null, expiryDate, expiryDate, q.limit, q.offset).all<any>();
    return c.json({
      data: results.map((l) => ({ ...leaseDto(l), tenantName: l.tenant_name, unitNumber: l.unit_number, propertyName: l.property_name })),
    });
  },
);

// POST /api/leases — creates a DRAFT. Rent/deposit default to the unit's values.
r.post(
  '/',
  validate('json', z.object({
    unitId: z.string().min(1),
    tenantId: z.string().min(1),
    startDate: isoDate,
    endDate: isoDate,
    rentAmount: kes.optional(),
    depositAmount: kes.optional(),
    paymentDay: z.number().int().min(1).max(28).default(1),
    terms: z.string().max(10000).optional(),
  })),
  async (c) => {
    const b = c.req.valid('json');
    if (b.endDate <= b.startDate) throw badRequest('End date must be after start date', 'invalid_dates');
    const unit = await getUnitInOrg(c.env.DB, b.unitId, orgOf(c));
    if (!unit) throw notFound('Unit not found');
    const tenant = await c.env.DB.prepare('SELECT id FROM tenants WHERE id = ? AND organization_id = ?')
      .bind(b.tenantId, orgOf(c)).first();
    if (!tenant) throw notFound('Tenant not found');

    const id = crypto.randomUUID();
    await c.env.DB.prepare(
      `INSERT INTO leases (id, organization_id, unit_id, tenant_id, start_date, end_date, rent_amount, deposit_amount, payment_day, terms, created_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    ).bind(id, orgOf(c), b.unitId, b.tenantId, b.startDate, b.endDate, b.rentAmount ?? unit.rent_amount,
      b.depositAmount ?? unit.deposit_amount, b.paymentDay, b.terms ?? null, c.get('user').id).run();
    await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'lease.create', entityType: 'lease', entityId: id });
    return c.json({ data: leaseDto(await getLease(c, id)) }, 201);
  },
);

// GET /api/leases/:id
r.get('/:id', async (c) => {
  const l = await getLease(c, c.req.param('id'));
  if (!l) throw notFound('Lease not found');
  return c.json({ data: leaseDto(l) });
});

// PATCH /api/leases/:id — drafts only; an active lease is changed via renew/terminate
r.patch(
  '/:id',
  validate('json', z.object({
    startDate: isoDate, endDate: isoDate, rentAmount: kes, depositAmount: kes,
    paymentDay: z.number().int().min(1).max(28), terms: z.string().max(10000),
  }).partial()),
  async (c) => {
    const id = c.req.param('id');
    const l: any = await getLease(c, id);
    if (!l) throw notFound('Lease not found');
    if (l.status !== 'draft') throw conflict('Only draft leases can be edited', 'not_draft');
    const b = c.req.valid('json');
    const start = b.startDate ?? l.start_date;
    const end = b.endDate ?? l.end_date;
    if (end <= start) throw badRequest('End date must be after start date', 'invalid_dates');
    const set = buildSet({
      start_date: b.startDate, end_date: b.endDate, rent_amount: b.rentAmount,
      deposit_amount: b.depositAmount, payment_day: b.paymentDay, terms: b.terms, updated_at: nowIso(),
    });
    await c.env.DB.prepare(`UPDATE leases SET ${set!.sql} WHERE id = ?`).bind(...set!.values, id).run();
    await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'lease.update', entityType: 'lease', entityId: id, after: b });
    return c.json({ data: leaseDto(await getLease(c, id)) });
  },
);

// POST /api/leases/:id/activate — lease -> active and unit -> occupied, atomically.
// The unique index "one active lease per unit" is the final guard against races.
r.post(
  '/:id/activate',
  validate('json', z.object({ depositReceived: z.boolean().default(false), signedAt: isoDate.optional() })),
  async (c) => {
    const id = c.req.param('id');
    const b = c.req.valid('json');
    const l: any = await getLease(c, id);
    if (!l) throw notFound('Lease not found');
    if (l.status !== 'draft') throw conflict('Only draft leases can be activated', 'not_draft');
    const unit = await getUnitInOrg(c.env.DB, l.unit_id, orgOf(c));
    if (!unit || unit.status === 'occupied') throw conflict('Unit is already occupied', 'unit_occupied');
    if (unit.status === 'maintenance') throw conflict('Unit is under maintenance', 'unit_unavailable');

    const now = nowIso();
    try {
      await c.env.DB.batch([
        c.env.DB.prepare(
          `UPDATE leases SET status = 'active', signed_at = ?, deposit_paid = ?, updated_at = ? WHERE id = ? AND status = 'draft'`,
        ).bind(b.signedAt ? `${b.signedAt}T00:00:00.000Z` : now, b.depositReceived ? l.deposit_amount : 0, now, id),
        c.env.DB.prepare(`UPDATE units SET status = 'occupied', updated_at = ? WHERE id = ?`).bind(now, l.unit_id),
      ]);
    } catch (e) {
      if (isUnique(e)) throw conflict('Unit already has an active lease', 'unit_occupied');
      throw e;
    }
    await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'lease.activate', entityType: 'lease', entityId: id });
    await generateInvoices(c.env, today(), { leaseId: id }); // first (possibly prorated) invoice
    return c.json({ data: leaseDto(await getLease(c, id)) });
  },
);

// POST /api/leases/:id/terminate — lease -> terminated, unit -> vacant, unpaid future invoices cancelled
r.post(
  '/:id/terminate',
  validate('json', z.object({ reason: z.string().min(3).max(500), terminationDate: isoDate.optional() })),
  async (c) => {
    const id = c.req.param('id');
    const b = c.req.valid('json');
    const l: any = await getLease(c, id);
    if (!l) throw notFound('Lease not found');
    if (l.status !== 'active') throw conflict('Only active leases can be terminated', 'not_active');
    const date = b.terminationDate ?? today();
    const now = nowIso();
    await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE leases SET status = 'terminated', terminated_at = ?, termination_reason = ?, updated_at = ? WHERE id = ? AND status = 'active'`,
      ).bind(`${date}T00:00:00.000Z`, b.reason, now, id),
      c.env.DB.prepare(`UPDATE units SET status = 'vacant', updated_at = ? WHERE id = ?`).bind(now, l.unit_id),
      c.env.DB.prepare(
        `UPDATE invoices SET status = 'cancelled', updated_at = ?
         WHERE lease_id = ? AND status = 'pending' AND amount_paid = 0 AND due_date > ?`,
      ).bind(now, id, date),
    ]);
    await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'lease.terminate', entityType: 'lease', entityId: id, after: b });
    return c.json({ data: leaseDto(await getLease(c, id)) });
  },
);

// POST /api/leases/:id/renew — old lease -> renewed, new active lease starts the day after; unit stays occupied
r.post(
  '/:id/renew',
  validate('json', z.object({ newEndDate: isoDate, newRentAmount: kes.optional(), newStartDate: isoDate.optional() })),
  async (c) => {
    const id = c.req.param('id');
    const b = c.req.valid('json');
    const l: any = await getLease(c, id);
    if (!l) throw notFound('Lease not found');
    if (l.status !== 'active') throw conflict('Only active leases can be renewed', 'not_active');
    const start = b.newStartDate ?? addDays(l.end_date, 1);
    if (b.newEndDate <= start) throw badRequest('New end date must be after the new start date', 'invalid_dates');

    const newId = crypto.randomUUID();
    const now = nowIso();
    try {
      await c.env.DB.batch([
        c.env.DB.prepare(`UPDATE leases SET status = 'renewed', updated_at = ? WHERE id = ? AND status = 'active'`).bind(now, id),
        c.env.DB.prepare(
          `INSERT INTO leases (id, organization_id, unit_id, tenant_id, start_date, end_date, rent_amount, deposit_amount,
             deposit_paid, payment_day, status, signed_at, terms, created_by)
           VALUES (?,?,?,?,?,?,?,?,?,?,'active',?,?,?)`,
        ).bind(newId, orgOf(c), l.unit_id, l.tenant_id, start, b.newEndDate, b.newRentAmount ?? l.rent_amount,
          l.deposit_amount, l.deposit_paid, l.payment_day, now, l.terms, c.get('user').id),
      ]);
    } catch (e) {
      if (isUnique(e)) throw conflict('Unit already has an active lease', 'unit_occupied');
      throw e;
    }
    await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'lease.renew', entityType: 'lease', entityId: newId, before: { previousLeaseId: id } });
    return c.json({ data: leaseDto(await getLease(c, newId)) }, 201);
  },
);

// POST /api/leases/:id/deposit — record (part of) the security deposit
r.post(
  '/:id/deposit',
  validate('json', z.object({
    amount: kesPositive,
    method: z.enum(['mpesa', 'bank_transfer', 'card', 'cash', 'other']),
    transactionRef: z.string().trim().min(3).max(100).optional(),
    notes: z.string().max(500).optional(),
  })),
  async (c) => {
    const b = c.req.valid('json');
    const res = await recordDeposit(c.env, {
      orgId: orgOf(c), leaseId: c.req.param('id'), amount: b.amount, method: b.method, ref: b.transactionRef?.toUpperCase() ?? null,
      recordedBy: c.get('user').id, notes: b.notes,
    });
    await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'lease.deposit', entityType: 'lease', entityId: c.req.param('id'), after: { amount: toKes(b.amount) } });
    return c.json({ data: { ...res, lease: leaseDto(await getLease(c, c.req.param('id'))) } }, 201);
  },
);

export default r;
