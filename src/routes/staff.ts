import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../types';
import { validate } from '../lib/validate';
import { conflict, forbidden, notFound } from '../lib/errors';
import { audit } from '../lib/audit';
import { normalizeKePhone } from '../lib/phone';
import { ownerGuard, orgOf } from '../lib/ctx';
import { prepareResetInsert } from '../lib/invite';
import { sendInvite } from '../lib/notify';
import { effectiveRole } from '../lib/roles';

const INVITE_TTL_MS = 7 * 24 * 3600 * 1000;
const dto = (u: any) => ({ id: u.id, fullName: u.full_name, role: effectiveRole(u), phone: u.phone, email: u.email, isActive: !!u.is_active, lastLoginAt: u.last_login_at, activated: !!u.password_hash });

const r = new Hono<AppEnv>();
r.use('*', ownerGuard);

// GET /api/staff
r.get('/', async (c) => {
  const { results } = await c.env.DB.prepare(`SELECT * FROM users WHERE organization_id = ? AND role IN ('landlord','manager') ORDER BY role, full_name`).bind(orgOf(c)).all();
  return c.json({ data: results.map(dto) });
});

// POST /api/staff — invite a property manager; they set their password with the SMS code
r.post(
  '/',
  validate('json', z.object({
    fullName: z.string().trim().min(2).max(120),
    phone: z.string().transform((v, ctx) => { const p = normalizeKePhone(v); if (!p) ctx.addIssue({ code: 'custom', message: 'Invalid Kenyan phone number' }); return p as string; }),
    email: z.string().email().toLowerCase().optional(),
    role: z.enum(['manager', 'caretaker']).default('manager'),   // a caretaker is view-only
  })),
  async (c) => {
    const b = c.req.valid('json');
    const dup = await c.env.DB.prepare('SELECT 1 FROM users WHERE phone = ? OR (email IS NOT NULL AND email = ?) LIMIT 1').bind(b.phone, b.email ?? null).first();
    if (dup) throw conflict('A user with this phone or email already exists', 'account_exists');
    const id = crypto.randomUUID();
    const invite = await prepareResetInsert(c.env, id, INVITE_TTL_MS);
    await c.env.DB.batch([
      c.env.DB.prepare(`INSERT INTO users (id, organization_id, role, access, full_name, email, phone) VALUES (?,?,'manager',?,?,?,?)`).bind(id, orgOf(c), b.role === 'caretaker' ? 'view_only' : 'full', b.fullName, b.email ?? null, b.phone),
      invite.stmt,
    ]);
    const org = await c.env.DB.prepare('SELECT name FROM organizations WHERE id = ?').bind(orgOf(c)).first<{ name: string }>();
    await sendInvite(c.env, { phone: b.phone, name: b.fullName, orgName: org?.name ?? 'your landlord', code: invite.displayCode });
    await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: `staff.invite.${b.role}`, entityType: 'user', entityId: id });
    const row = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
    return c.json({ data: { ...dto(row), devInviteCode: c.env.ENVIRONMENT !== 'production' ? invite.displayCode : undefined } }, 201);
  },
);

// PATCH /api/staff/:id — activate / deactivate a manager (landlords cannot deactivate themselves)
r.patch('/:id', validate('json', z.object({ isActive: z.boolean() })), async (c) => {
  const id = c.req.param('id');
  const u = await c.env.DB.prepare(`SELECT * FROM users WHERE id = ? AND organization_id = ? AND role = 'manager'`).bind(id, orgOf(c)).first<any>();
  if (!u) throw notFound('Manager not found');
  if (id === c.get('user').id) throw forbidden('You cannot change your own access');
  const active = c.req.valid('json').isActive ? 1 : 0;
  const now = new Date().toISOString();
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE users SET is_active = ?, updated_at = ? WHERE id = ?').bind(active, now, id),
    ...(active ? [] : [c.env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').bind(now, id)]),
  ]);
  await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: active ? 'staff.activate' : 'staff.deactivate', entityType: 'user', entityId: id });
  return c.json({ data: dto(await c.env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(id).first()) });
});

export default r;
