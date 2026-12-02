import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv, Env } from '../types';
import { validate } from '../lib/validate';
import { badRequest, conflict, notFound } from '../lib/errors';
import { audit } from '../lib/audit';
import { today } from '../lib/dates';
import { buildSet, isUniqueOn, nowIso } from '../lib/sql';
import { staffGuard, orgOf } from '../lib/ctx';
import { kes, toKes, toKesOrNull } from '../lib/money';
import { newTrackingNumber } from '../lib/billing';
import { notifyUser } from '../lib/notify';
import { assertOwnUploads, fileUrls } from '../lib/storage';

export const MAINT_SELECT = `
  SELECT m.*, un.unit_number, p.id AS property_id, p.name AS property_name, tu.full_name AS tenant_name, au.full_name AS assignee_name
  FROM maintenance_requests m
  JOIN units un ON un.id = m.unit_id JOIN properties p ON p.id = un.property_id
  LEFT JOIN tenants t ON t.id = m.tenant_id LEFT JOIN users tu ON tu.id = t.user_id
  LEFT JOIN users au ON au.id = m.assigned_to`;

export const maintenanceDto = (m: any) => ({
  id: m.id,
  trackingNumber: m.tracking_number,
  unitId: m.unit_id,
  unitNumber: m.unit_number,
  propertyId: m.property_id,
  propertyName: m.property_name,
  tenantId: m.tenant_id,
  tenantName: m.tenant_name,
  title: m.title,
  description: m.description,
  category: m.category,
  priority: m.priority,
  status: m.status,
  photos: fileUrls(m.photos),
  assignedTo: m.assigned_to,
  assignedToName: m.assignee_name,
  estimatedCost: toKesOrNull(m.estimated_cost),
  actualCost: toKesOrNull(m.actual_cost),
  rating: m.rating,
  completedAt: m.completed_at,
  createdAt: m.created_at,
  updatedAt: m.updated_at,
});

export const CATEGORIES = ['plumbing', 'electrical', 'appliance', 'structural', 'pest', 'security', 'cleaning', 'general'] as const;
export const PRIORITIES = ['low', 'medium', 'high', 'emergency'] as const;
export const STATUSES = ['open', 'assigned', 'in_progress', 'on_hold', 'completed', 'cancelled'] as const;
export const OPEN_STATUSES = `('open','assigned','in_progress','on_hold')`;

const TRANSITIONS: Record<string, readonly string[]> = {
  open: ['assigned', 'in_progress', 'on_hold', 'completed', 'cancelled'],
  assigned: ['open', 'in_progress', 'on_hold', 'completed', 'cancelled'],
  in_progress: ['assigned', 'on_hold', 'completed', 'cancelled'],
  on_hold: ['open', 'assigned', 'in_progress', 'completed', 'cancelled'],
  completed: [],
  cancelled: [],
};

/** Inserts a request with a unique tracking number. */
export async function createRequest(env: Env, o: {
  orgId: string; unitId: string; tenantId: string | null; title: string; description?: string; category?: string;
  priority: string; photos: string[]; estimatedCost?: number | null; createdBy: string;
}): Promise<string> {
  const id = crypto.randomUUID();
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO maintenance_requests (id, organization_id, unit_id, tenant_id, tracking_number, title, description, category, priority, photos, estimated_cost, created_by)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        ).bind(id, o.orgId, o.unitId, o.tenantId, newTrackingNumber(today()), o.title, o.description ?? null, o.category ?? 'general',
          o.priority, JSON.stringify(o.photos), o.estimatedCost ?? null, o.createdBy),
        env.DB.prepare(`INSERT INTO maintenance_events (id, request_id, actor_id, from_status, to_status, note) VALUES (?,?,?,NULL,'open','Request created')`)
          .bind(crypto.randomUUID(), id, o.createdBy),
      ]);
      return id;
    } catch (e) {
      if (!isUniqueOn(e, 'tracking_number')) throw e;
    }
  }
  throw new Error('Could not allocate a tracking number');
}

async function tenantUserOf(env: Env, tenantId: string | null) {
  if (!tenantId) return null;
  const t = await env.DB.prepare('SELECT user_id FROM tenants WHERE id = ?').bind(tenantId).first<{ user_id: string | null }>();
  return t?.user_id ?? null;
}

const STATUS_TEXT: Record<string, string> = {
  assigned: 'has been assigned to someone', in_progress: 'is now in progress', on_hold: 'is on hold',
  completed: 'has been completed', cancelled: 'was cancelled', open: 'was re-opened',
};

/** Moves a request to a new status, records the event and tells the tenant. */
async function transition(env: Env, m: any, to: string, actor: string, note: string | null, extra: Record<string, unknown> = {}) {
  if (m.status === to && !note) return;
  if (m.status !== to && !TRANSITIONS[m.status]?.includes(to)) throw conflict(`Cannot move a ${m.status.replace('_', ' ')} request to ${to.replace('_', ' ')}`, 'invalid_transition');
  const now = nowIso();
  const set = buildSet({ status: to, updated_at: now, completed_at: to === 'completed' ? now : undefined, ...extra })!;
  await env.DB.batch([
    env.DB.prepare(`UPDATE maintenance_requests SET ${set.sql} WHERE id = ?`).bind(...set.values, m.id),
    env.DB.prepare('INSERT INTO maintenance_events (id, request_id, actor_id, from_status, to_status, note) VALUES (?,?,?,?,?,?)')
      .bind(crypto.randomUUID(), m.id, actor, m.status, to, note),
  ]);
  if (m.status !== to) {
    const tu = await tenantUserOf(env, m.tenant_id);
    if (tu) {
      await notifyUser(env, {
        userId: tu, type: 'maintenance', title: `Request ${m.tracking_number} updated`,
        body: `"${m.title}" ${STATUS_TEXT[to] ?? to}${note ? `: ${note}` : ''}`, data: { requestId: m.id },
        sms: to === 'completed',
      });
    }
  }
}

const r = new Hono<AppEnv>();
r.use('*', staffGuard);

const getReq = (env: Env, id: string, orgId: string) => env.DB.prepare(`${MAINT_SELECT} WHERE m.id = ? AND m.organization_id = ?`).bind(id, orgId).first<any>();

// GET /api/maintenance?status=active|open|assigned|in_progress|on_hold|completed|cancelled&priority=&propertyId=&unitId=&assignedTo=
r.get(
  '/',
  validate('query', z.object({
    status: z.enum(['active', 'all', ...STATUSES]).default('active'),
    priority: z.enum(PRIORITIES).optional(),
    propertyId: z.string().optional(), unitId: z.string().optional(), assignedTo: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(200).default(100), offset: z.coerce.number().int().min(0).default(0),
  })),
  async (c) => {
    const q = c.req.valid('query');
    const where = ['m.organization_id = ?'];
    const params: unknown[] = [orgOf(c)];
    if (q.status === 'active') where.push(`m.status IN ${OPEN_STATUSES}`);
    else if (q.status !== 'all') { where.push('m.status = ?'); params.push(q.status); }
    if (q.priority) { where.push('m.priority = ?'); params.push(q.priority); }
    if (q.propertyId) { where.push('p.id = ?'); params.push(q.propertyId); }
    if (q.unitId) { where.push('m.unit_id = ?'); params.push(q.unitId); }
    if (q.assignedTo) { where.push('m.assigned_to = ?'); params.push(q.assignedTo); }
    const { results } = await c.env.DB.prepare(
      `${MAINT_SELECT} WHERE ${where.join(' AND ')}
       ORDER BY CASE m.priority WHEN 'emergency' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, m.created_at DESC LIMIT ? OFFSET ?`,
    ).bind(...params, q.limit, q.offset).all();
    return c.json({ data: results.map(maintenanceDto), paging: { limit: q.limit, offset: q.offset } });
  },
);

// POST /api/maintenance — staff logs a request (on behalf of a tenant, or for the building)
r.post(
  '/',
  validate('json', z.object({
    unitId: z.string().min(1), tenantId: z.string().optional(), title: z.string().trim().min(3).max(200),
    description: z.string().max(4000).optional(), category: z.enum(CATEGORIES).default('general'),
    priority: z.enum(PRIORITIES).default('medium'), photos: z.array(z.string()).max(8).default([]), estimatedCost: kes.optional(),
  })),
  async (c) => {
    const b = c.req.valid('json');
    const unit = await c.env.DB.prepare('SELECT u.id FROM units u JOIN properties p ON p.id = u.property_id WHERE u.id = ? AND p.organization_id = ?')
      .bind(b.unitId, orgOf(c)).first();
    if (!unit) throw notFound('Unit not found');
    let tenantId = b.tenantId ?? null;
    if (tenantId) {
      if (!(await c.env.DB.prepare('SELECT 1 FROM tenants WHERE id = ? AND organization_id = ?').bind(tenantId, orgOf(c)).first())) throw notFound('Tenant not found');
    } else {
      const l = await c.env.DB.prepare(`SELECT tenant_id FROM leases WHERE unit_id = ? AND status = 'active'`).bind(b.unitId).first<{ tenant_id: string }>();
      tenantId = l?.tenant_id ?? null;
    }
    await assertOwnUploads(c.env, c.get('user'), b.photos);
    const id = await createRequest(c.env, { orgId: orgOf(c), unitId: b.unitId, tenantId, title: b.title, description: b.description, category: b.category, priority: b.priority, photos: b.photos, estimatedCost: b.estimatedCost, createdBy: c.get('user').id });
    await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'maintenance.create', entityType: 'maintenance', entityId: id });
    return c.json({ data: maintenanceDto(await getReq(c.env, id, orgOf(c))) }, 201);
  },
);

// GET /api/maintenance/:id — with its status timeline
r.get('/:id', async (c) => {
  const m = await getReq(c.env, c.req.param('id'), orgOf(c));
  if (!m) throw notFound('Request not found');
  const { results } = await c.env.DB.prepare(
    `SELECT e.*, u.full_name AS actor_name FROM maintenance_events e LEFT JOIN users u ON u.id = e.actor_id WHERE e.request_id = ? ORDER BY e.created_at, e.rowid`,
  ).bind(m.id).all<any>();
  return c.json({
    data: {
      ...maintenanceDto(m),
      events: results.map((e) => ({ id: e.id, fromStatus: e.from_status, toStatus: e.to_status, note: e.note, actorName: e.actor_name, createdAt: e.created_at })),
    },
  });
});

// PATCH /api/maintenance/:id
r.patch(
  '/:id',
  validate('json', z.object({
    title: z.string().trim().min(3).max(200), description: z.string().max(4000), category: z.enum(CATEGORIES),
    priority: z.enum(PRIORITIES), estimatedCost: kes, actualCost: kes,
  }).partial()),
  async (c) => {
    const id = c.req.param('id');
    const m = await getReq(c.env, id, orgOf(c));
    if (!m) throw notFound('Request not found');
    if (m.status === 'cancelled') throw conflict('Cancelled requests cannot be edited', 'request_closed');
    const b = c.req.valid('json');
    const set = buildSet({
      title: b.title, description: b.description, category: b.category, priority: b.priority,
      estimated_cost: b.estimatedCost, actual_cost: b.actualCost, updated_at: nowIso(),
    })!;
    await c.env.DB.prepare(`UPDATE maintenance_requests SET ${set.sql} WHERE id = ?`).bind(...set.values, id).run();
    await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'maintenance.update', entityType: 'maintenance', entityId: id, after: b });
    return c.json({ data: maintenanceDto(await getReq(c.env, id, orgOf(c))) });
  },
);

// POST /api/maintenance/:id/assign — assignedTo is a staff user id (or null to unassign)
r.post(
  '/:id/assign',
  validate('json', z.object({ assignedTo: z.string().nullable(), priority: z.enum(PRIORITIES).optional(), note: z.string().max(500).optional() })),
  async (c) => {
    const id = c.req.param('id');
    const m = await getReq(c.env, id, orgOf(c));
    if (!m) throw notFound('Request not found');
    const b = c.req.valid('json');
    if (b.assignedTo) {
      const staff = await c.env.DB.prepare(`SELECT id FROM users WHERE id = ? AND organization_id = ? AND role IN ('landlord','manager') AND is_active = 1`).bind(b.assignedTo, orgOf(c)).first();
      if (!staff) throw badRequest('Assignee must be an active staff member of this organization', 'invalid_assignee');
    }
    const to = b.assignedTo ? (m.status === 'open' ? 'assigned' : m.status) : (m.status === 'assigned' ? 'open' : m.status);
    await transition(c.env, m, to, c.get('user').id, b.note ?? (b.assignedTo ? 'Assigned' : 'Unassigned'), { assigned_to: b.assignedTo, priority: b.priority });
    if (b.assignedTo && b.assignedTo !== c.get('user').id) {
      await notifyUser(c.env, { userId: b.assignedTo, type: 'maintenance', title: 'Maintenance job assigned', body: `${m.tracking_number} · ${m.property_name} ${m.unit_number}: ${m.title}`, data: { requestId: id } });
    }
    await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'maintenance.assign', entityType: 'maintenance', entityId: id, after: b });
    return c.json({ data: maintenanceDto(await getReq(c.env, id, orgOf(c))) });
  },
);

// POST /api/maintenance/:id/status
r.post(
  '/:id/status',
  validate('json', z.object({ status: z.enum(['open', 'in_progress', 'on_hold', 'cancelled']), note: z.string().max(500).optional() })),
  async (c) => {
    const id = c.req.param('id');
    const m = await getReq(c.env, id, orgOf(c));
    if (!m) throw notFound('Request not found');
    const b = c.req.valid('json');
    await transition(c.env, m, b.status, c.get('user').id, b.note ?? null);
    return c.json({ data: maintenanceDto(await getReq(c.env, id, orgOf(c))) });
  },
);

// POST /api/maintenance/:id/complete
r.post(
  '/:id/complete',
  validate('json', z.object({ actualCost: kes.optional(), note: z.string().max(500).optional() })),
  async (c) => {
    const id = c.req.param('id');
    const m = await getReq(c.env, id, orgOf(c));
    if (!m) throw notFound('Request not found');
    const b = c.req.valid('json');
    await transition(c.env, m, 'completed', c.get('user').id, b.note ?? 'Work completed', { actual_cost: b.actualCost });
    await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'maintenance.complete', entityType: 'maintenance', entityId: id, after: { actualCost: b.actualCost != null ? toKes(b.actualCost) : null } });
    return c.json({ data: maintenanceDto(await getReq(c.env, id, orgOf(c))) });
  },
);

export default r;
