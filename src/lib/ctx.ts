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

/**
 * landlord, manager or caretaker, always scoped to an organization. Caretakers are VIEW-ONLY: every method other than
 * GET is refused for them here, so all existing staff routes are read-only for a caretaker without touching each one.
 * (They change things only through the routes that use `caretakerGuard` below: clearances and change requests.)
 */
export const staffGuard = createMiddleware<AppEnv>(async (c, next) => {
  await guard(['landlord', 'manager', 'caretaker'])(c, async () => {});
  if (c.get('user').role === 'caretaker' && c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    throw forbidden('Caretakers have view-only access. Send a change request to the landlord instead.');
  }
  await next();
});
/** landlord or manager only: money, reports and anything a caretaker must not see or change */
export const fullStaffGuard = guard(['landlord', 'manager']);
/** caretaker-capable writes (move-out clearance, change requests) */
export const caretakerGuard = guard(['landlord', 'manager', 'caretaker']);
/** landlord only (billing settings, managing staff) */
export const ownerGuard = guard(['landlord']);
/** tenant portal */
export const tenantGuard = guard(['tenant']);
/** any signed-in user that belongs to an organization (not caretakers: this guards private tenant conversations) */
export const memberGuard = guard(['landlord', 'manager', 'tenant']);
/** like memberGuard but caretakers too (viewing and uploading files) */
export const anyMemberGuard = guard(['landlord', 'manager', 'caretaker', 'tenant']);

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
