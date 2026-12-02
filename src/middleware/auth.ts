import { createMiddleware } from 'hono/factory';
import type { AppEnv, Role } from '../types';
import { verifyJwt } from '../lib/crypto';
import { forbidden, unauthorized } from '../lib/errors';

type AccessClaims = { sub: string; org: string | null; role: Role; pur?: string };

export const requireAuth = createMiddleware<AppEnv>(async (c, next) => {
  const header = c.req.header('Authorization');
  if (!header?.startsWith('Bearer ')) throw unauthorized('Missing token');
  const claims = await verifyJwt<AccessClaims>(header.slice(7), c.env.JWT_SECRET);
  if (!claims) throw unauthorized('Invalid or expired token', 'token_expired');
  // special-purpose tokens (e.g. receipt links) are signed with the same secret but must never act as a login
  if (claims.pur || !claims.role) throw unauthorized('Invalid token', 'invalid_token');
  c.set('user', { id: claims.sub, orgId: claims.org, role: claims.role });
  await next();
});

export const requireRole = (...roles: Role[]) =>
  createMiddleware<AppEnv>(async (c, next) => {
    const user = c.get('user');
    if (!roles.includes(user.role)) throw forbidden('Insufficient permissions');
    await next();
  });

/** Staff routes (landlord/manager) must always be scoped to an organization. */
export const requireOrg = createMiddleware<AppEnv>(async (c, next) => {
  if (!c.get('user').orgId) throw forbidden('No organization on this account');
  await next();
});
