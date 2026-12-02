import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv, Env } from '../types';
import { validate } from '../lib/validate';
import { notFound } from '../lib/errors';
import { audit } from '../lib/audit';
import { isoDate, addDays, today } from '../lib/dates';
import { staffGuard, orgOf } from '../lib/ctx';
import { assertOwnUploads, fileUrl } from '../lib/storage';

export const DOC_TYPES = ['lease', 'id', 'inspection', 'receipt', 'notice', 'other'] as const;

export const documentDto = (d: any) => ({
  id: d.id, name: d.name, relatedType: d.related_type, relatedId: d.related_id, tenantId: d.tenant_id,
  url: fileUrl(d.file_key), size: d.file_size, mime: d.mime_type, expiresAt: d.expires_at, createdAt: d.created_at,
  tenantName: d.tenant_name ?? undefined,
});

/** Registers an already-uploaded file as a document. Shared by staff and tenant routes. */
export async function createDocument(env: Env, o: {
  orgId: string; user: AppEnv['Variables']['user']; key: string; name: string; relatedType: string; relatedId?: string | null;
  tenantId?: string | null; expiresAt?: string | null;
}) {
  await assertOwnUploads(env, o.user, [o.key]);
  const head = await env.FILES.head(o.key);
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO documents (id, organization_id, related_type, related_id, tenant_id, name, file_key, file_size, mime_type, uploaded_by, expires_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  ).bind(id, o.orgId, o.relatedType, o.relatedId ?? null, o.tenantId ?? null, o.name, o.key, head?.size ?? null,
    head?.httpMetadata?.contentType ?? null, o.user.id, o.expiresAt ?? null).run();
  return id;
}

const r = new Hono<AppEnv>();
r.use('*', staffGuard);

const SELECT = `SELECT d.*, tu.full_name AS tenant_name FROM documents d LEFT JOIN tenants t ON t.id = d.tenant_id LEFT JOIN users tu ON tu.id = t.user_id`;

// GET /api/documents?tenantId=&relatedType=&relatedId=&expiringInDays=
r.get(
  '/',
  validate('query', z.object({
    tenantId: z.string().optional(), relatedType: z.enum(DOC_TYPES).optional(), relatedId: z.string().optional(),
    expiringInDays: z.coerce.number().int().min(1).max(730).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(100), offset: z.coerce.number().int().min(0).default(0),
  })),
  async (c) => {
    const q = c.req.valid('query');
    const where = ['d.organization_id = ?'];
    const params: unknown[] = [orgOf(c)];
    if (q.tenantId) { where.push('d.tenant_id = ?'); params.push(q.tenantId); }
    if (q.relatedType) { where.push('d.related_type = ?'); params.push(q.relatedType); }
    if (q.relatedId) { where.push('d.related_id = ?'); params.push(q.relatedId); }
    if (q.expiringInDays) { where.push('d.expires_at IS NOT NULL AND d.expires_at <= ?'); params.push(addDays(today(), q.expiringInDays)); }
    const { results } = await c.env.DB.prepare(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY d.created_at DESC LIMIT ? OFFSET ?`)
      .bind(...params, q.limit, q.offset).all();
    return c.json({ data: results.map(documentDto) });
  },
);

// POST /api/documents — attach an uploaded file (POST /api/files first) to a tenant, lease, etc.
r.post(
  '/',
  validate('json', z.object({
    key: z.string().min(10), name: z.string().trim().min(1).max(200), relatedType: z.enum(DOC_TYPES).default('other'),
    relatedId: z.string().optional(), tenantId: z.string().optional(), expiresAt: isoDate.optional(),
  })),
  async (c) => {
    const b = c.req.valid('json');
    if (b.tenantId && !(await c.env.DB.prepare('SELECT 1 FROM tenants WHERE id = ? AND organization_id = ?').bind(b.tenantId, orgOf(c)).first()))
      throw notFound('Tenant not found');
    let tenantId = b.tenantId ?? null;
    if (b.relatedType === 'lease' && b.relatedId) {
      const lease = await c.env.DB.prepare('SELECT id, tenant_id FROM leases WHERE id = ? AND organization_id = ?').bind(b.relatedId, orgOf(c)).first<{ id: string; tenant_id: string }>();
      if (!lease) throw notFound('Lease not found');
      tenantId = tenantId ?? lease.tenant_id; // the tenant can see their own lease
      await c.env.DB.prepare('UPDATE leases SET document_key = ?, updated_at = ? WHERE id = ?').bind(b.key, new Date().toISOString(), lease.id).run();
    }
    const id = await createDocument(c.env, { orgId: orgOf(c), user: c.get('user'), key: b.key, name: b.name, relatedType: b.relatedType, relatedId: b.relatedId, tenantId, expiresAt: b.expiresAt });
    await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'document.create', entityType: 'document', entityId: id });
    const row = await c.env.DB.prepare(`${SELECT} WHERE d.id = ?`).bind(id).first();
    return c.json({ data: documentDto(row) }, 201);
  },
);

// GET /api/documents/:id
r.get('/:id', async (c) => {
  const d = await c.env.DB.prepare(`${SELECT} WHERE d.id = ? AND d.organization_id = ?`).bind(c.req.param('id'), orgOf(c)).first();
  if (!d) throw notFound('Document not found');
  return c.json({ data: documentDto(d) });
});

// DELETE /api/documents/:id — also removes the stored object when nothing else points at it
r.delete('/:id', async (c) => {
  const id = c.req.param('id');
  const d = await c.env.DB.prepare('SELECT * FROM documents WHERE id = ? AND organization_id = ?').bind(id, orgOf(c)).first<any>();
  if (!d) throw notFound('Document not found');
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM documents WHERE id = ?').bind(id),
    c.env.DB.prepare('UPDATE leases SET document_key = NULL WHERE document_key = ?').bind(d.file_key),
  ]);
  const still = await c.env.DB.prepare('SELECT 1 FROM documents WHERE file_key = ? LIMIT 1').bind(d.file_key).first();
  if (!still) await c.env.FILES.delete(d.file_key);
  await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'document.delete', entityType: 'document', entityId: id });
  return c.json({ data: { ok: true } });
});

export default r;
