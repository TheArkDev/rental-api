import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../types';
import { validate } from '../lib/validate';
import { notFound } from '../lib/errors';
import { audit } from '../lib/audit';
import { staffGuard, orgOf } from '../lib/ctx';
import { notifyUser } from '../lib/notify';

export const announcementDto = (a: any) => ({
  id: a.id, title: a.title, body: a.body, propertyId: a.property_id, propertyName: a.property_name ?? null,
  createdBy: a.author_name ?? null, createdAt: a.created_at,
});
export const ANNOUNCEMENT_SELECT = `SELECT a.*, p.name AS property_name, u.full_name AS author_name FROM announcements a
  LEFT JOIN properties p ON p.id = a.property_id LEFT JOIN users u ON u.id = a.created_by`;

const r = new Hono<AppEnv>();
r.use('*', staffGuard);

r.get('/', async (c) => {
  const { results } = await c.env.DB.prepare(`${ANNOUNCEMENT_SELECT} WHERE a.organization_id = ? ORDER BY a.created_at DESC LIMIT 100`).bind(orgOf(c)).all();
  return c.json({ data: results.map(announcementDto) });
});

// POST /api/announcements — whole organization, or one property. Tenants get an in-app notification (and optionally an SMS).
r.post(
  '/',
  validate('json', z.object({ title: z.string().trim().min(3).max(150), body: z.string().trim().min(3).max(2000), propertyId: z.string().optional(), sendSms: z.boolean().default(false) })),
  async (c) => {
    const b = c.req.valid('json');
    if (b.propertyId && !(await c.env.DB.prepare('SELECT 1 FROM properties WHERE id = ? AND organization_id = ?').bind(b.propertyId, orgOf(c)).first())) throw notFound('Property not found');
    const id = crypto.randomUUID();
    await c.env.DB.prepare('INSERT INTO announcements (id, organization_id, property_id, title, body, created_by) VALUES (?,?,?,?,?,?)')
      .bind(id, orgOf(c), b.propertyId ?? null, b.title, b.body, c.get('user').id).run();

    const { results } = await (b.propertyId
      ? c.env.DB.prepare(
          `SELECT DISTINCT t.user_id FROM tenants t JOIN leases l ON l.tenant_id = t.id AND l.status = 'active' JOIN units u ON u.id = l.unit_id
           WHERE t.organization_id = ? AND u.property_id = ? AND t.user_id IS NOT NULL LIMIT 500`,
        ).bind(orgOf(c), b.propertyId)
      : c.env.DB.prepare(
          `SELECT DISTINCT t.user_id FROM tenants t JOIN leases l ON l.tenant_id = t.id AND l.status = 'active'
           WHERE t.organization_id = ? AND t.user_id IS NOT NULL LIMIT 500`,
        ).bind(orgOf(c))
    ).all<{ user_id: string }>();
    for (const t of results) {
      if (t.user_id) await notifyUser(c.env, { userId: t.user_id, type: 'announcement', title: b.title, body: b.body.slice(0, 140), data: { announcementId: id }, sms: b.sendSms });
    }
    await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'announcement.create', entityType: 'announcement', entityId: id, after: { recipients: results.length } });
    const row = await c.env.DB.prepare(`${ANNOUNCEMENT_SELECT} WHERE a.id = ?`).bind(id).first();
    return c.json({ data: { ...announcementDto(row), recipients: results.length } }, 201);
  },
);

r.delete('/:id', async (c) => {
  const res = await c.env.DB.prepare('DELETE FROM announcements WHERE id = ? AND organization_id = ?').bind(c.req.param('id'), orgOf(c)).run();
  if (!res.meta.changes) throw notFound('Announcement not found');
  return c.json({ data: { ok: true } });
});

export default r;
