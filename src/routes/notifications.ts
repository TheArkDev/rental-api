import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../types';
import { validate } from '../lib/validate';
import { requireAuth } from '../middleware/auth';

const dto = (n: any) => ({
  id: n.id, title: n.title, body: n.body, type: n.type, data: n.data ? JSON.parse(n.data) : null, isRead: !!n.is_read, createdAt: n.created_at,
});

const r = new Hono<AppEnv>();
r.use('*', requireAuth);

// GET /api/notifications?unread=1&limit=&before=
r.get(
  '/',
  validate('query', z.object({ unread: z.enum(['1', '0']).optional(), limit: z.coerce.number().int().min(1).max(100).default(40), before: z.string().optional() })),
  async (c) => {
    const q = c.req.valid('query');
    const uid = c.get('user').id;
    const { results } = await c.env.DB.prepare(
      `SELECT * FROM notifications WHERE user_id = ? AND (? IS NULL OR is_read = 0) AND (? IS NULL OR created_at < ?)
       ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    ).bind(uid, q.unread === '1' ? 1 : null, q.before ?? null, q.before ?? null, q.limit).all();
    const unread = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND is_read = 0').bind(uid).first<{ n: number }>();
    return c.json({ data: results.map(dto), unread: unread?.n ?? 0 });
  },
);

// PATCH /api/notifications/read-all  (registered before /read so the static paths never shadow each other)
r.patch('/read-all', async (c) => {
  const res = await c.env.DB.prepare('UPDATE notifications SET is_read = 1 WHERE user_id = ? AND is_read = 0').bind(c.get('user').id).run();
  return c.json({ data: { updated: res.meta.changes } });
});

// PATCH /api/notifications/read  { ids: [...] }
r.patch('/read', validate('json', z.object({ ids: z.array(z.string()).min(1).max(100) })), async (c) => {
  const { ids } = c.req.valid('json');
  const res = await c.env.DB.prepare(`UPDATE notifications SET is_read = 1 WHERE user_id = ? AND id IN (${ids.map(() => '?').join(',')})`)
    .bind(c.get('user').id, ...ids).run();
  return c.json({ data: { updated: res.meta.changes } });
});

export default r;
