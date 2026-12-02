import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../types';
import { validate } from '../lib/validate';
import { forbidden, notFound } from '../lib/errors';
import { audit } from '../lib/audit';
import { buildSet, nowIso } from '../lib/sql';
import { normalizeKePhone } from '../lib/phone';
import { staffGuard, orgOf, ownerGuard } from '../lib/ctx';
import { toKes, kes } from '../lib/money';

const dto = (o: any) => ({ id: o.id, name: o.name, phone: o.phone, email: o.email, logoUrl: o.logo_url, plan: o.plan, createdAt: o.created_at });

export const lateFeeDto = (r: any) => r && ({
  id: r.id, propertyId: r.property_id, graceDays: r.grace_days, feeType: r.fee_type,
  // flat fees are KES; percent fees are expressed as a percentage of rent (basis points / 100)
  feeValue: r.fee_type === 'flat' ? toKes(r.fee_value) : r.fee_value / 100,
  maxFee: r.max_fee == null ? null : toKes(r.max_fee), isActive: !!r.is_active,
});

const r = new Hono<AppEnv>();

// GET /api/organizations — the caller's own organization (a landlord/manager only ever sees one)
r.get('/', staffGuard, async (c) => {
  const o = await c.env.DB.prepare('SELECT * FROM organizations WHERE id = ?').bind(orgOf(c)).first();
  return c.json({ data: o ? [dto(o)] : [] });
});

const ownOrg = (c: any) => {
  if (c.req.param('id') !== orgOf(c)) throw forbidden('You can only access your own organization');
};

r.get('/:id', staffGuard, async (c) => {
  ownOrg(c);
  const o = await c.env.DB.prepare('SELECT * FROM organizations WHERE id = ?').bind(orgOf(c)).first();
  if (!o) throw notFound('Organization not found');
  return c.json({ data: dto(o) });
});

r.patch(
  '/:id',
  ownerGuard,
  validate('json', z.object({
    name: z.string().trim().min(2).max(120),
    phone: z.string().transform((v, ctx) => { const p = normalizeKePhone(v); if (!p) ctx.addIssue({ code: 'custom', message: 'Invalid Kenyan phone number' }); return p as string; }),
    email: z.string().email().toLowerCase(),
  }).partial()),
  async (c) => {
    ownOrg(c);
    const b = c.req.valid('json');
    const set = buildSet({ name: b.name, phone: b.phone, email: b.email, updated_at: nowIso() })!;
    await c.env.DB.prepare(`UPDATE organizations SET ${set.sql} WHERE id = ?`).bind(...set.values, orgOf(c)).run();
    await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'organization.update', entityType: 'organization', entityId: orgOf(c), after: b });
    return c.json({ data: dto(await c.env.DB.prepare('SELECT * FROM organizations WHERE id = ?').bind(orgOf(c)).first()) });
  },
);

// GET /api/organizations/:id/late-fee-rule — the organization-wide default rule (or null)
r.get('/:id/late-fee-rule', staffGuard, async (c) => {
  ownOrg(c);
  const rule = await c.env.DB.prepare('SELECT * FROM late_fee_rules WHERE organization_id = ? AND property_id IS NULL').bind(orgOf(c)).first();
  return c.json({ data: lateFeeDto(rule) ?? null });
});

// PUT /api/organizations/:id/late-fee-rule
r.put(
  '/:id/late-fee-rule',
  ownerGuard,
  validate('json', z.object({
    graceDays: z.number().int().min(0).max(60),
    feeType: z.enum(['flat', 'percent']),
    feeValue: z.number().min(0).max(1_000_000),   // KES when flat, % of rent when percent
    maxFee: kes.nullable().optional(),
    isActive: z.boolean().default(true),
  }).refine((b) => b.feeType !== 'percent' || b.feeValue <= 100, { message: 'Percent cannot exceed 100', path: ['feeValue'] })),
  async (c) => {
    ownOrg(c);
    const b = c.req.valid('json');
    const value = Math.round(b.feeValue * 100); // flat: KES -> cents, percent: % -> basis points
    const existing = await c.env.DB.prepare('SELECT id FROM late_fee_rules WHERE organization_id = ? AND property_id IS NULL').bind(orgOf(c)).first<{ id: string }>();
    if (existing) {
      await c.env.DB.prepare('UPDATE late_fee_rules SET grace_days = ?, fee_type = ?, fee_value = ?, max_fee = ?, is_active = ? WHERE id = ?')
        .bind(b.graceDays, b.feeType, value, b.maxFee ?? null, b.isActive ? 1 : 0, existing.id).run();
    } else {
      await c.env.DB.prepare('INSERT INTO late_fee_rules (id, organization_id, grace_days, fee_type, fee_value, max_fee, is_active) VALUES (?,?,?,?,?,?,?)')
        .bind(crypto.randomUUID(), orgOf(c), b.graceDays, b.feeType, value, b.maxFee ?? null, b.isActive ? 1 : 0).run();
    }
    await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'late_fee_rule.update', entityType: 'organization', entityId: orgOf(c), after: b });
    const rule = await c.env.DB.prepare('SELECT * FROM late_fee_rules WHERE organization_id = ? AND property_id IS NULL').bind(orgOf(c)).first();
    return c.json({ data: lateFeeDto(rule) });
  },
);

export default r;
