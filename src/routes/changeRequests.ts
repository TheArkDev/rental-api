// A caretaker cannot edit anything. When something needs changing they ask the landlord here.
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../types';
import { validate } from '../lib/validate';
import { conflict, notFound } from '../lib/errors';
import { audit } from '../lib/audit';
import { caretakerGuard, fullStaffGuard, orgOf } from '../lib/ctx';
import { notifyOwners, notifyUser } from '../lib/notify';

const dto = (x: any) => ({
  id: x.id, entityType: x.entity_type, entityId: x.entity_id, title: x.title, details: x.details, status: x.status,
  responseNote: x.response_note, createdAt: x.created_at, resolvedAt: x.resolved_at, requestedBy: x.requested_by, requestedByName: x.requester_name,
});
const SELECT = `SELECT x.*, u.full_name AS requester_name FROM change_requests x JOIN users u ON u.id = x.requested_by`;

const r = new Hono<AppEnv>();
r.use('*', caretakerGuard);

// GET /api/change-requests?status= — a caretaker sees their own requests; landlords and managers see all
r.get('/', validate('query', z.object({ status: z.enum(['open', 'done', 'declined']).optional() })), async (c) => {
  const u = c.get('user'); const st = c.req.valid('query').status ?? null;
  const { results } = await c.env.DB.prepare(`${SELECT} WHERE x.organization_id = ? AND (? IS NULL OR x.status = ?) AND (? != 'caretaker' OR x.requested_by = ?) ORDER BY x.created_at DESC LIMIT 100`)
    .bind(orgOf(c), st, st, u.role, u.id).all<any>();
  return c.json({ data: results.map(dto) });
});

// POST /api/change-requests
r.post('/', validate('json', z.object({
  title: z.string().trim().min(3).max(200), details: z.string().trim().max(2000).optional(),
  entityType: z.enum(['unit', 'tenant', 'lease', 'invoice', 'maintenance', 'property', 'other']).default('other'), entityId: z.string().max(100).optional(),
})), async (c) => {
  const b = c.req.valid('json'); const u = c.get('user'); const id = crypto.randomUUID();
  await c.env.DB.prepare('INSERT INTO change_requests (id, organization_id, requested_by, entity_type, entity_id, title, details) VALUES (?,?,?,?,?,?,?)')
    .bind(id, orgOf(c), u.id, b.entityType, b.entityId ?? null, b.title, b.details ?? null).run();
  await notifyOwners(c.env, orgOf(c), { type: 'change_request', title: 'Change requested', body: b.title, data: { changeRequestId: id } });
  await audit(c, { orgId: orgOf(c), userId: u.id, action: 'change_request.create', entityType: 'change_request', entityId: id });
  return c.json({ data: dto(await c.env.DB.prepare(`${SELECT} WHERE x.id = ?`).bind(id).first()) }, 201);
});

// PATCH /api/change-requests/:id { status: done|declined, note } — landlord/manager, after making the change themselves
r.patch('/:id', fullStaffGuard, validate('json', z.object({ status: z.enum(['done', 'declined']), note: z.string().trim().max(500).optional() })), async (c) => {
  const x = await c.env.DB.prepare('SELECT * FROM change_requests WHERE id = ? AND organization_id = ?').bind(c.req.param('id'), orgOf(c)).first<any>();
  if (!x) throw notFound('Request not found');
  if (x.status !== 'open') throw conflict('This request was already answered', 'already_resolved');
  const b = c.req.valid('json');
  await c.env.DB.prepare('UPDATE change_requests SET status = ?, response_note = ?, resolved_by = ?, resolved_at = ? WHERE id = ?').bind(b.status, b.note ?? null, c.get('user').id, new Date().toISOString(), x.id).run();
  await notifyUser(c.env, { userId: x.requested_by, type: 'change_request', title: b.status === 'done' ? 'Change made' : 'Change declined', body: `${x.title}${b.note ? `: ${b.note}` : ''}`, data: { changeRequestId: x.id } });
  await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: `change_request.${b.status}`, entityType: 'change_request', entityId: x.id });
  return c.json({ data: dto(await c.env.DB.prepare(`${SELECT} WHERE x.id = ?`).bind(x.id).first()) });
});

export default r;
