import { createMiddleware } from 'hono/factory';
import type { Context } from 'hono';
import type { AppEnv, Role } from '../types';
import { requireAuth } from '../middleware/auth';
import { forbidden } from './errors';

const noop = async () => {};

const guard = (roles: Role[], needOrg = true) =>
  createMiddleware<AppEnv>(async (c, next) => {
    await requireAuth(c, noop); // throws 401 when the token is missing/invalid
    const u = c.get('user');
    if (!roles.includes(u.role)) throw forbidden('Insufficient permissions');
    if (needOrg && !u.orgId) throw forbidden('No organization on this account');
    await next();
  });

/** landlord or manager, always scoped to an organization */
export const staffGuard = guard(['landlord', 'manager']);
/** landlord only (billing settings, managing staff) */
export const ownerGuard = guard(['landlord']);
/** tenant portal */
export const tenantGuard = guard(['tenant']);
/** any signed-in user that belongs to an organization */
export const memberGuard = guard(['landlord', 'manager', 'tenant']);

export const orgOf = (c: Context<AppEnv>): string => c.get('user').orgId as string;
export const userOf = (c: Context<AppEnv>) => c.get('user');

export type TenantCtx = { id: string; organization_id: string; user_id: string };

/** Resolves the tenants row behind the signed-in tenant user. */
export async function tenantOf(c: Context<AppEnv>): Promise<TenantCtx> {
  const t = await c.env.DB.prepare('SELECT id, organization_id, user_id FROM tenants WHERE user_id = ?')
    .bind(c.get('user').id)
    .first<TenantCtx>();
  if (!t) throw forbidden('No tenant profile on this account');
  return t;
}
