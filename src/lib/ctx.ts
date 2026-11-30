import type { Context } from 'hono';
import { every } from 'hono/combine';
import type { AppEnv } from '../types';
import { requireAuth, requireOrg, requireRole } from '../middleware/auth';

export const staffGuard = every(requireAuth, requireOrg, requireRole('landlord', 'manager'));
export const orgOf = (c: Context<AppEnv>) => c.get('user').orgId as string;
