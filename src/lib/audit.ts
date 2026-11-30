import type { Context } from 'hono';
import type { AppEnv } from '../types';

type AuditInput = {
  orgId?: string | null;
  userId?: string | null;
  action: string;
  entityType?: string;
  entityId?: string;
  before?: unknown;
  after?: unknown;
};

export async function audit(c: Context<AppEnv>, a: AuditInput) {
  try {
    await c.env.DB.prepare(
      `INSERT INTO audit_logs (id, organization_id, user_id, action, entity_type, entity_id, before_json, after_json, ip)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        crypto.randomUUID(),
        a.orgId ?? null,
        a.userId ?? null,
        a.action,
        a.entityType ?? null,
        a.entityId ?? null,
        a.before ? JSON.stringify(a.before) : null,
        a.after ? JSON.stringify(a.after) : null,
        c.req.header('cf-connecting-ip') ?? null,
      )
      .run();
  } catch (e) {
    console.error('audit failed', e); // never block the request on audit failure
  }
}
