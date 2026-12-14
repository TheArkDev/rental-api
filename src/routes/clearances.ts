// Move-out clearance (caretaker) and deposit refund (landlord/manager).
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../types';
import { validate } from '../lib/validate';
import { conflict, notFound, unprocessable } from '../lib/errors';
import { audit } from '../lib/audit';
import { caretakerGuard, fullStaffGuard, orgOf } from '../lib/ctx';
import { ceilKes, kes, toCents, toKes } from '../lib/money';
import { isoDate, today } from '../lib/dates';
import { Damage, clearanceDto, finalWaterCharge, settlement } from '../lib/clearance';
import { insertReading, lastReading } from '../lib/utilities';
import { applyCredits } from '../lib/credits';
import { applyPayment } from '../lib/payments';
import { notifyOwners, notifyUser } from '../lib/notify';

const r = new Hono<AppEnv>();
r.use('*', caretakerGuard);

const SELECT = `SELECT x.*, un.unit_number, p.name AS property_name, tu.full_name AS tenant_name
  FROM lease_clearances x JOIN leases l ON l.id = x.lease_id JOIN units un ON un.id = l.unit_id JOIN properties p ON p.id = un.property_id
  JOIN tenants t ON t.id = l.tenant_id LEFT JOIN users tu ON tu.id = t.user_id`;

const damageIn = z.object({ item: z.string().trim().min(2).max(200), cost: kes.default(0) });
const money = (n: number) => `KES ${toKes(n).toLocaleString('en-KE')}`;

// GET /api/clearances?leaseId=&status=
r.get('/', validate('query', z.object({ leaseId: z.string().optional(), status: z.enum(['cleared', 'refunded']).optional() })), async (c) => {
  const q = c.req.valid('query');
  const { results } = await c.env.DB.prepare(`${SELECT} WHERE x.organization_id = ? AND (? IS NULL OR x.lease_id = ?) AND (? IS NULL OR x.status = ?) ORDER BY x.cleared_at DESC LIMIT 100`)
    .bind(orgOf(c), q.leaseId ?? null, q.leaseId ?? null, q.status ?? null, q.status ?? null).all<any>();
  return c.json({ data: results.map(clearanceDto) });
});

// GET /api/clearances/preview?leaseId= — what the refund would be right now (for the caretaker's checklist and the landlord)
r.get('/preview', validate('query', z.object({ leaseId: z.string().min(1) })), async (c) => {
  const lease = await c.env.DB.prepare('SELECT * FROM leases WHERE id = ? AND organization_id = ?').bind(c.req.valid('query').leaseId, orgOf(c)).first<any>();
  if (!lease) throw notFound('Lease not found');
  const s = await settlement(c.env, lease, { damagesTotal: 0, finalWater: 0 });
  return c.json({ data: { securityDepositPaid: toKes(s.securityPaid), utilityDepositPaid: toKes(s.utilityPaid), creditBalance: toKes(s.credit), outstanding: toKes(s.outstanding), refund: toKes(s.refund), owed: toKes(s.owed) } });
});

// POST /api/clearances — the caretaker (or staff) signs the unit off after inspecting it and reading the meters
r.post(
  '/',
  validate('json', z.object({
    leaseId: z.string().min(1), waterReading: z.number().min(0).optional(), electricityReading: z.number().min(0).optional(),
    keysReturned: z.boolean().default(false), damages: z.array(damageIn).max(30).default([]), notes: z.string().max(1000).optional(),
    vacateDate: isoDate.optional(),
  })),
  async (c) => {
    const b = c.req.valid('json');
    const lease = await c.env.DB.prepare(
      `SELECT l.*, un.property_id, un.water_meter_no, un.electricity_meter_no, t.user_id AS tenant_user FROM leases l JOIN units un ON un.id = l.unit_id JOIN tenants t ON t.id = l.tenant_id WHERE l.id = ? AND l.organization_id = ?`,
    ).bind(b.leaseId, orgOf(c)).first<any>();
    if (!lease) throw notFound('Lease not found');
    if (!['active', 'expired'].includes(lease.status)) throw conflict('Only an active lease can be cleared', 'not_active');
    if (await c.env.DB.prepare('SELECT 1 FROM lease_clearances WHERE lease_id = ?').bind(b.leaseId).first()) throw conflict('This lease has already been cleared', 'already_cleared');
    const vacate = b.vacateDate ?? lease.vacate_date ?? today();

    if (b.waterReading != null) {
      const prev = await lastReading(c.env, lease.unit_id, 'water');
      if (prev && b.waterReading < prev.reading) throw unprocessable(`The water reading cannot be lower than the previous one (${prev.reading})`, 'reading_lower');
    }
    const damages: Damage[] = b.damages.map((d) => ({ item: d.item, cost: ceilKes(d.cost) }));
    const damagesTotal = damages.reduce((a, d) => a + d.cost, 0);
    const water = await finalWaterCharge(c.env, lease, lease.property_id, b.waterReading ?? null);
    const s = await settlement(c.env, lease, { damagesTotal, finalWater: water });
    const id = crypto.randomUUID();
    const stmts = [
      c.env.DB.prepare(
        `INSERT INTO lease_clearances (id, organization_id, lease_id, status, vacate_date, water_reading, electricity_reading, keys_returned, damages, damages_total, final_water_charge, outstanding, credit_balance,
           security_deposit_paid, utility_deposit_paid, refund_amount, amount_owed, notes, cleared_by) VALUES (?,?,?, 'cleared', ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).bind(id, orgOf(c), b.leaseId, vacate, b.waterReading ?? null, b.electricityReading ?? null, b.keysReturned ? 1 : 0, JSON.stringify(damages), damagesTotal, water, s.outstanding, s.credit,
        s.securityPaid, s.utilityPaid, s.refund, s.owed, b.notes ?? null, c.get('user').id),
    ];
    if (b.waterReading != null) stmts.push(insertReading(c.env, { orgId: orgOf(c), unitId: lease.unit_id, leaseId: lease.id, type: 'water', meterNo: lease.water_meter_no, reading: b.waterReading, date: today(), source: 'move_out', by: c.get('user').id }));
    if (b.electricityReading != null) stmts.push(insertReading(c.env, { orgId: orgOf(c), unitId: lease.unit_id, leaseId: lease.id, type: 'electricity', meterNo: lease.electricity_meter_no, reading: b.electricityReading, date: today(), source: 'move_out', by: c.get('user').id }));
    await c.env.DB.batch(stmts);

    await notifyOwners(c.env, orgOf(c), { type: 'clearance', title: 'Unit cleared for refund', body: `Caretaker cleared the unit. Refund due: ${money(s.refund)}${s.owed ? `; tenant still owes ${money(s.owed)}` : ''}.`, data: { clearanceId: id, leaseId: b.leaseId }, sms: true });
    if (lease.tenant_user) await notifyUser(c.env, { userId: lease.tenant_user, type: 'clearance', title: 'Move-out check completed', body: 'The caretaker has cleared your unit. Your landlord will now process your deposit refund.', data: { leaseId: b.leaseId } });
    await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'clearance.create', entityType: 'lease', entityId: b.leaseId, after: { damagesTotal: toKes(damagesTotal), refund: toKes(s.refund) } });
    return c.json({ data: clearanceDto(await c.env.DB.prepare(`${SELECT} WHERE x.id = ?`).bind(id).first()) }, 201);
  },
);

// PATCH /api/clearances/:id — the landlord adjusts the damages after the caretaker's assessment (before refunding)
r.patch('/:id', fullStaffGuard, validate('json', z.object({ damages: z.array(damageIn).max(30), notes: z.string().max(1000).optional() })), async (c) => {
  const x = await c.env.DB.prepare('SELECT * FROM lease_clearances WHERE id = ? AND organization_id = ?').bind(c.req.param('id'), orgOf(c)).first<any>();
  if (!x) throw notFound('Clearance not found');
  if (x.status === 'refunded') throw conflict('The deposit was already refunded', 'already_refunded');
  const b = c.req.valid('json');
  const lease = await c.env.DB.prepare('SELECT l.*, un.property_id FROM leases l JOIN units un ON un.id = l.unit_id WHERE l.id = ?').bind(x.lease_id).first<any>();
  const damages: Damage[] = b.damages.map((d) => ({ item: d.item, cost: ceilKes(d.cost) }));
  const total = damages.reduce((a, d) => a + d.cost, 0);
  const s = await settlement(c.env, lease, { damagesTotal: total, finalWater: x.final_water_charge });
  await c.env.DB.prepare('UPDATE lease_clearances SET damages = ?, damages_total = ?, outstanding = ?, credit_balance = ?, refund_amount = ?, amount_owed = ?, notes = COALESCE(?, notes) WHERE id = ?')
    .bind(JSON.stringify(damages), total, s.outstanding, s.credit, s.refund, s.owed, b.notes ?? null, x.id).run();
  await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'clearance.adjust', entityType: 'lease', entityId: x.lease_id, after: { damagesTotal: toKes(total) } });
  return c.json({ data: clearanceDto(await c.env.DB.prepare(`${SELECT} WHERE x.id = ?`).bind(x.id).first()) });
});

// POST /api/clearances/:id/refund — pays unpaid bills out of the deposits, records the refund and closes the lease
r.post(
  '/:id/refund',
  fullStaffGuard,
  validate('json', z.object({ method: z.enum(['mpesa', 'bank_transfer', 'cash', 'other']), reference: z.string().trim().max(100).optional(), notes: z.string().max(500).optional() })),
  async (c) => {
    const x = await c.env.DB.prepare('SELECT * FROM lease_clearances WHERE id = ? AND organization_id = ?').bind(c.req.param('id'), orgOf(c)).first<any>();
    if (!x) throw notFound('Clearance not found');
    if (x.status === 'refunded') throw conflict('The deposit was already refunded', 'already_refunded');
    const b = c.req.valid('json');
    const lease = await c.env.DB.prepare('SELECT l.*, un.property_id, t.user_id AS tenant_user FROM leases l JOIN units un ON un.id = l.unit_id JOIN tenants t ON t.id = l.tenant_id WHERE l.id = ?').bind(x.lease_id).first<any>();

    await applyCredits(c.env, lease.id);                                   // overpayments settle open bills first
    const s = await settlement(c.env, lease, { damagesTotal: x.damages_total, finalWater: x.final_water_charge });
    // unpaid bills are paid out of the deposits (after damages and the final water bill)
    let pool = Math.max(0, s.securityPaid + s.utilityPaid + s.credit - x.damages_total - x.final_water_charge);
    const { results: open } = await c.env.DB.prepare(
      `SELECT id, total_amount - amount_paid AS due FROM invoices WHERE lease_id = ? AND status IN ('pending','partial','overdue') AND amount_paid < total_amount AND kind != 'utility_deposit' ORDER BY due_date, id`,
    ).bind(lease.id).all<{ id: string; due: number }>();
    for (const inv of open) {
      const pay = Math.min(pool, inv.due);
      if (pay <= 0) break;
      await applyPayment(c.env, { orgId: orgOf(c), invoiceId: inv.id, amount: pay, method: 'other', recordedBy: c.get('user').id, notes: 'Settled from deposit at move-out', strict: true });
      pool -= pay;
    }
    const refund = pool; const owed = s.owed;
    const now = new Date().toISOString();
    await c.env.DB.batch([
      c.env.DB.prepare(`UPDATE lease_clearances SET status = 'refunded', refund_amount = ?, amount_owed = ?, outstanding = ?, credit_balance = ?, refunded_by = ?, refunded_at = ?, refund_method = ?, refund_reference = ? WHERE id = ? AND status = 'cleared'`)
        .bind(refund, owed, s.outstanding, s.credit, c.get('user').id, now, b.method, b.reference ?? null, x.id),
      c.env.DB.prepare(`UPDATE payments SET kind = 'refunded', notes = COALESCE(notes || ' | ', '') || 'Returned at move-out' WHERE lease_id = ? AND invoice_id IS NULL AND kind = 'rent'`).bind(lease.id),
      c.env.DB.prepare(`UPDATE leases SET status = 'terminated', terminated_at = ?, termination_reason = ?, updated_at = ? WHERE id = ? AND status IN ('active','expired')`)
        .bind(`${x.vacate_date}T00:00:00.000Z`, 'Tenant vacated; unit cleared', now, lease.id),
      c.env.DB.prepare(`UPDATE units SET status = 'vacant', updated_at = ? WHERE id = ? AND NOT EXISTS (SELECT 1 FROM leases WHERE unit_id = ? AND status = 'active')`).bind(now, lease.unit_id, lease.unit_id),
      c.env.DB.prepare(`UPDATE invoices SET status = 'cancelled', notes = 'Cancelled at move-out', updated_at = ? WHERE lease_id = ? AND status IN ('pending','overdue') AND amount_paid = 0 AND kind = 'utility_deposit'`).bind(now, lease.id),
    ]);
    if (lease.tenant_user) {
      await notifyUser(c.env, { userId: lease.tenant_user, type: 'refund', title: 'Deposit refund', body: refund > 0 ? `${money(refund)} refunded via ${b.method.replace('_', ' ')}${b.reference ? ` (${b.reference})` : ''}.` : (owed > 0 ? `No refund is due. ${money(owed)} remains unpaid.` : 'No refund is due after deductions.'), data: { leaseId: lease.id }, sms: true });
    }
    await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'clearance.refund', entityType: 'lease', entityId: lease.id, after: { refund: toKes(refund), owed: toKes(owed), method: b.method } });
    return c.json({ data: clearanceDto(await c.env.DB.prepare(`${SELECT} WHERE x.id = ?`).bind(x.id).first()) });
  },
);

export default r;
