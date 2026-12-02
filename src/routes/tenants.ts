import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../types';
import { validate } from '../lib/validate';
import { conflict, notFound } from '../lib/errors';
import { audit } from '../lib/audit';
import { prepareResetInsert } from '../lib/invite';
import { sendInvite } from '../lib/notify';
import { normalizeKePhone } from '../lib/phone';
import { buildSet, isUnique, nowIso, pageQuery } from '../lib/sql';
import { staffGuard, orgOf } from '../lib/ctx';
import { toKes } from '../lib/money';
import { leaseDto } from './leases';

const r = new Hono<AppEnv>();
r.use('*', staffGuard);

const INVITE_TTL_MS = 7 * 24 * 3600 * 1000;

const phoneSchema = z.string().transform((v, ctx) => {
  const p = normalizeKePhone(v);
  if (!p) ctx.addIssue({ code: 'custom', message: 'Invalid Kenyan phone number' });
  return p as string;
});

const dto = (t: any) => ({
  id: t.id,
  userId: t.user_id,
  fullName: t.full_name,
  phone: t.phone,
  email: t.email,
  nationalId: t.national_id,
  kraPin: t.kra_pin,
  emergencyName: t.emergency_name,
  emergencyPhone: t.emergency_phone,
  occupation: t.occupation,
  notes: t.notes,
  createdAt: t.created_at,
  ...(t.balance !== undefined && {
    balance: toKes(t.balance),
    currentUnit: t.unit_number ? `${t.property_name} · ${t.unit_number}` : null,
    leaseEnd: t.lease_end ?? null,
  }),
});

const SELECT_ONE = `SELECT t.*, u.full_name, u.phone, u.email FROM tenants t
                    LEFT JOIN users u ON u.id = t.user_id WHERE t.id = ? AND t.organization_id = ?`;

const fields = {
  fullName: z.string().min(2).max(120),
  phone: phoneSchema,
  email: z.string().email().toLowerCase().optional(),
  nationalId: z.string().max(50).optional(),
  kraPin: z.string().max(50).optional(),
  emergencyName: z.string().max(120).optional(),
  emergencyPhone: phoneSchema.optional(),
  occupation: z.string().max(100).optional(),
  notes: z.string().max(2000).optional(),
};

// GET /api/tenants?status=active|past&q=
r.get(
  '/',
  validate('query', pageQuery().extend({ status: z.enum(['active', 'past']).optional() })),
  async (c) => {
    const { limit, offset, q, status } = c.req.valid('query');
    const like = q ? `%${q}%` : null;
    const { results } = await c.env.DB.prepare(
      `SELECT t.*, u.full_name, u.phone, u.email, un.unit_number, p.name AS property_name, l.end_date AS lease_end,
         (SELECT COALESCE(SUM(i.total_amount - i.amount_paid), 0) FROM invoices i JOIN leases l2 ON l2.id = i.lease_id
           WHERE l2.tenant_id = t.id AND i.status IN ('pending','partial','overdue')) AS balance
       FROM tenants t
       LEFT JOIN users u ON u.id = t.user_id
       LEFT JOIN leases l ON l.tenant_id = t.id AND l.status = 'active'
       LEFT JOIN units un ON un.id = l.unit_id
       LEFT JOIN properties p ON p.id = un.property_id
       WHERE t.organization_id = ?
         AND (? IS NULL OR u.full_name LIKE ? OR u.phone LIKE ? OR t.national_id LIKE ?)
         AND (? IS NULL OR (? = 'active' AND l.id IS NOT NULL) OR (? = 'past' AND l.id IS NULL))
       GROUP BY t.id ORDER BY u.full_name LIMIT ? OFFSET ?`,
    ).bind(orgOf(c), like, like, like, like, status ?? null, status ?? null, status ?? null, limit, offset).all();
    return c.json({ data: results.map(dto), paging: { limit, offset } });
  },
);

// POST /api/tenants — creates the tenant, their login account, and an invite token.
// The invite token is redeemed through POST /api/auth/reset-password (tenant sets their own password).
r.post('/', validate('json', z.object(fields)), async (c) => {
  const b = c.req.valid('json');
  const db = c.env.DB;
  const dup = await db.prepare('SELECT 1 FROM users WHERE phone = ? OR (email IS NOT NULL AND email = ?) LIMIT 1')
    .bind(b.phone, b.email ?? null).first();
  if (dup) throw conflict('A user with this phone or email already exists', 'account_exists');

  const userId = crypto.randomUUID();
  const tenantId = crypto.randomUUID();
  const invite = await prepareResetInsert(c.env, userId, INVITE_TTL_MS);

  await db.batch([
    db.prepare(`INSERT INTO users (id, organization_id, role, full_name, email, phone) VALUES (?,?,?,?,?,?)`)
      .bind(userId, orgOf(c), 'tenant', b.fullName, b.email ?? null, b.phone),
    db.prepare(
      `INSERT INTO tenants (id, user_id, organization_id, national_id, kra_pin, emergency_name, emergency_phone, occupation, notes)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    ).bind(tenantId, userId, orgOf(c), b.nationalId ?? null, b.kraPin ?? null, b.emergencyName ?? null,
      b.emergencyPhone ?? null, b.occupation ?? null, b.notes ?? null),
    invite.stmt,
  ]);
  await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'tenant.create', entityType: 'tenant', entityId: tenantId });

  const row = await db.prepare(SELECT_ONE).bind(tenantId, orgOf(c)).first();
  const org = await db.prepare('SELECT name FROM organizations WHERE id = ?').bind(orgOf(c)).first<{ name: string }>();
  await sendInvite(c.env, { phone: b.phone, name: b.fullName, orgName: org?.name ?? 'your landlord', code: invite.displayCode });
  const dev = c.env.ENVIRONMENT !== 'production';
  return c.json({ data: { ...dto(row), devInviteToken: dev ? invite.token : undefined, devInviteCode: dev ? invite.displayCode : undefined } }, 201);
});

// POST /api/tenants/:id/resend-invite — new code for a tenant who has not set a password yet
r.post('/:id/resend-invite', async (c) => {
  const t = await c.env.DB.prepare(
    `SELECT t.id, u.id AS user_id, u.full_name, u.phone, u.password_hash FROM tenants t JOIN users u ON u.id = t.user_id WHERE t.id = ? AND t.organization_id = ?`,
  ).bind(c.req.param('id'), orgOf(c)).first<any>();
  if (!t) throw notFound('Tenant not found');
  if (t.password_hash) throw conflict('This tenant has already activated their account', 'already_active');
  const invite = await prepareResetInsert(c.env, t.user_id, INVITE_TTL_MS);
  await invite.stmt.run();
  const org = await c.env.DB.prepare('SELECT name FROM organizations WHERE id = ?').bind(orgOf(c)).first<{ name: string }>();
  await sendInvite(c.env, { phone: t.phone, name: t.full_name, orgName: org?.name ?? 'your landlord', code: invite.displayCode });
  return c.json({ data: { ok: true, devInviteCode: c.env.ENVIRONMENT !== 'production' ? invite.displayCode : undefined } });
});

// GET /api/tenants/:id
r.get('/:id', async (c) => {
  const row = await c.env.DB.prepare(SELECT_ONE).bind(c.req.param('id'), orgOf(c)).first();
  if (!row) throw notFound('Tenant not found');
  return c.json({ data: dto(row) });
});

// PATCH /api/tenants/:id
r.patch('/:id', validate('json', z.object(fields).partial()), async (c) => {
  const id = c.req.param('id');
  const t = await c.env.DB.prepare(SELECT_ONE).bind(id, orgOf(c)).first<any>();
  if (!t) throw notFound('Tenant not found');
  const b = c.req.valid('json');

  const tSet = buildSet({
    national_id: b.nationalId, kra_pin: b.kraPin, emergency_name: b.emergencyName,
    emergency_phone: b.emergencyPhone, occupation: b.occupation, notes: b.notes, updated_at: nowIso(),
  });
  const uSet = buildSet({ full_name: b.fullName, phone: b.phone, email: b.email, updated_at: nowIso() });
  const stmts = [c.env.DB.prepare(`UPDATE tenants SET ${tSet!.sql} WHERE id = ?`).bind(...tSet!.values, id)];
  if ((b.fullName || b.phone || b.email) && t.user_id) {
    stmts.push(c.env.DB.prepare(`UPDATE users SET ${uSet!.sql} WHERE id = ?`).bind(...uSet!.values, t.user_id));
  }
  try {
    await c.env.DB.batch(stmts);
  } catch (e) {
    if (isUnique(e)) throw conflict('Phone or email already in use', 'account_exists');
    throw e;
  }
  await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'tenant.update', entityType: 'tenant', entityId: id });
  return c.json({ data: dto(await c.env.DB.prepare(SELECT_ONE).bind(id, orgOf(c)).first()) });
});

// GET /api/tenants/:id/leases
r.get('/:id/leases', async (c) => {
  const id = c.req.param('id');
  if (!(await c.env.DB.prepare('SELECT 1 FROM tenants WHERE id = ? AND organization_id = ?').bind(id, orgOf(c)).first()))
    throw notFound('Tenant not found');
  const { results } = await c.env.DB.prepare(
    `SELECT l.*, un.unit_number, p.name AS property_name FROM leases l
     JOIN units un ON un.id = l.unit_id JOIN properties p ON p.id = un.property_id
     WHERE l.tenant_id = ? AND l.organization_id = ? ORDER BY l.start_date DESC`,
  ).bind(id, orgOf(c)).all<any>();
  return c.json({ data: results.map((l) => ({ ...leaseDto(l), unitNumber: l.unit_number, propertyName: l.property_name })) });
});

// GET /api/tenants/:id/payments
r.get('/:id/payments', async (c) => {
  const id = c.req.param('id');
  if (!(await c.env.DB.prepare('SELECT 1 FROM tenants WHERE id = ? AND organization_id = ?').bind(id, orgOf(c)).first()))
    throw notFound('Tenant not found');
  const { results } = await c.env.DB.prepare(
    `SELECT pay.* FROM payments pay JOIN leases l ON l.id = pay.lease_id
     WHERE l.tenant_id = ? AND pay.organization_id = ? ORDER BY pay.paid_at DESC LIMIT 200`,
  ).bind(id, orgOf(c)).all<any>();
  return c.json({
    data: results.map((p) => ({
      id: p.id, invoiceId: p.invoice_id, amount: toKes(p.amount), method: p.payment_method,
      reference: p.transaction_ref, receiptNumber: p.receipt_number, paidAt: p.paid_at,
    })),
  });
});

export default r;
