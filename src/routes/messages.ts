import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../types';
import { validate } from '../lib/validate';
import { badRequest, notFound } from '../lib/errors';
import { memberGuard, orgOf, userOf } from '../lib/ctx';
import { notifyStaff, notifyUser } from '../lib/notify';
import { assertOwnUploads, fileUrls } from '../lib/storage';

// Model: one thread per tenant. Tenants write to "management" (recipient_id NULL, visible to every landlord/manager);
// staff reply to a specific tenant (recipient_id = tenant's user id).

const dto = (m: any, me: string) => ({
  id: m.id, senderId: m.sender_id, senderName: m.sender_name, mine: m.sender_id === me, body: m.body,
  attachments: fileUrls(m.attachments), isRead: !!m.is_read, createdAt: m.created_at,
});

const r = new Hono<AppEnv>();
r.use('*', memberGuard);

const isStaff = (role: string) => role === 'landlord' || role === 'manager';

// GET /api/messages/conversations — staff inbox: one row per tenant who has a thread
r.get('/conversations', async (c) => {
  const u = userOf(c);
  if (!isStaff(u.role)) throw badRequest('Tenants have a single conversation: GET /api/messages', 'not_staff');
  const { results } = await c.env.DB.prepare(
    `SELECT tu.id AS user_id, tu.full_name, t.id AS tenant_id,
       (SELECT body FROM messages m WHERE m.organization_id = ?1 AND (m.sender_id = tu.id OR m.recipient_id = tu.id) ORDER BY m.created_at DESC LIMIT 1) AS last_body,
       (SELECT created_at FROM messages m WHERE m.organization_id = ?1 AND (m.sender_id = tu.id OR m.recipient_id = tu.id) ORDER BY m.created_at DESC LIMIT 1) AS last_at,
       (SELECT COUNT(*) FROM messages m WHERE m.organization_id = ?1 AND m.sender_id = tu.id AND m.is_read = 0) AS unread
     FROM users tu JOIN tenants t ON t.user_id = tu.id
     WHERE tu.organization_id = ?1 AND tu.role = 'tenant' AND last_at IS NOT NULL
     ORDER BY last_at DESC LIMIT 100`,
  ).bind(orgOf(c)).all<any>();
  return c.json({
    data: results.map((x) => ({ userId: x.user_id, tenantId: x.tenant_id, name: x.full_name, lastMessage: x.last_body, lastAt: x.last_at, unread: x.unread })),
  });
});

// GET /api/messages/unread-count
r.get('/unread-count', async (c) => {
  const u = userOf(c);
  const row = await (isStaff(u.role)
    ? c.env.DB.prepare(`SELECT COUNT(*) AS n FROM messages m JOIN users s ON s.id = m.sender_id WHERE m.organization_id = ? AND s.role = 'tenant' AND m.is_read = 0`).bind(orgOf(c))
    : c.env.DB.prepare('SELECT COUNT(*) AS n FROM messages WHERE organization_id = ? AND recipient_id = ? AND is_read = 0').bind(orgOf(c), u.id)
  ).first<{ n: number }>();
  return c.json({ data: { unread: row?.n ?? 0 } });
});

// GET /api/messages?with=<tenantUserId>&before=<iso>&limit=  (tenants: their own thread, no `with`)
r.get(
  '/',
  validate('query', z.object({ with: z.string().optional(), before: z.string().optional(), limit: z.coerce.number().int().min(1).max(100).default(50) })),
  async (c) => {
    const u = userOf(c);
    const q = c.req.valid('query');
    let tenantUser = u.id;
    if (isStaff(u.role)) {
      if (!q.with) throw badRequest('Pass ?with=<tenant user id>', 'missing_with');
      const t = await c.env.DB.prepare(`SELECT id FROM users WHERE id = ? AND organization_id = ? AND role = 'tenant'`).bind(q.with, orgOf(c)).first();
      if (!t) throw notFound('Tenant not found');
      tenantUser = q.with;
    }
    const { results } = await c.env.DB.prepare(
      `SELECT m.*, s.full_name AS sender_name FROM messages m JOIN users s ON s.id = m.sender_id
       WHERE m.organization_id = ? AND (m.sender_id = ? OR m.recipient_id = ?) AND (? IS NULL OR m.created_at < ?)
       ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?`,
    ).bind(orgOf(c), tenantUser, tenantUser, q.before ?? null, q.before ?? null, q.limit).all<any>();
    // mark what the viewer has now seen
    if (isStaff(u.role)) {
      await c.env.DB.prepare('UPDATE messages SET is_read = 1 WHERE organization_id = ? AND sender_id = ? AND is_read = 0').bind(orgOf(c), tenantUser).run();
    } else {
      await c.env.DB.prepare('UPDATE messages SET is_read = 1 WHERE organization_id = ? AND recipient_id = ? AND is_read = 0').bind(orgOf(c), u.id).run();
    }
    return c.json({ data: results.reverse().map((m) => dto(m, u.id)) });
  },
);

// POST /api/messages — staff must pass recipientId (tenant user id); tenants always write to management
r.post(
  '/',
  validate('json', z.object({ body: z.string().trim().min(1).max(4000), recipientId: z.string().optional(), attachments: z.array(z.string()).max(5).default([]) })),
  async (c) => {
    const u = userOf(c);
    const b = c.req.valid('json');
    let recipient: string | null = null;
    if (isStaff(u.role)) {
      if (!b.recipientId) throw badRequest('recipientId is required', 'missing_recipient');
      const t = await c.env.DB.prepare(`SELECT id FROM users WHERE id = ? AND organization_id = ? AND role = 'tenant' AND is_active = 1`).bind(b.recipientId, orgOf(c)).first();
      if (!t) throw notFound('Tenant not found');
      recipient = b.recipientId;
    }
    await assertOwnUploads(c.env, u, b.attachments);
    const id = crypto.randomUUID();
    await c.env.DB.prepare('INSERT INTO messages (id, organization_id, sender_id, recipient_id, body, attachments) VALUES (?,?,?,?,?,?)')
      .bind(id, orgOf(c), u.id, recipient, b.body, JSON.stringify(b.attachments)).run();
    const row = await c.env.DB.prepare('SELECT m.*, s.full_name AS sender_name FROM messages m JOIN users s ON s.id = m.sender_id WHERE m.id = ?').bind(id).first();
    const name = (row as any).sender_name as string;
    const preview = b.body.length > 90 ? `${b.body.slice(0, 87)}...` : b.body;
    if (recipient) await notifyUser(c.env, { userId: recipient, type: 'message', title: `Message from ${name}`, body: preview, data: { messageId: id } });
    else await notifyStaff(c.env, orgOf(c), { type: 'message', title: `Message from ${name}`, body: preview, data: { messageId: id, tenantUserId: u.id } });
    return c.json({ data: dto(row, u.id) }, 201);
  },
);

// GET /api/messages/:id
r.get('/:id', async (c) => {
  const u = userOf(c);
  const m = await c.env.DB.prepare('SELECT m.*, s.full_name AS sender_name FROM messages m JOIN users s ON s.id = m.sender_id WHERE m.id = ? AND m.organization_id = ?')
    .bind(c.req.param('id'), orgOf(c)).first<any>();
  if (!m || (!isStaff(u.role) && m.sender_id !== u.id && m.recipient_id !== u.id)) throw notFound('Message not found');
  return c.json({ data: dto(m, u.id) });
});

export default r;
