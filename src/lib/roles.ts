import type { Role } from '../types';

/**
 * A caretaker is stored as role 'manager' + access 'view_only' (the users.role CHECK constraint cannot be widened
 * without rebuilding the table). Everything outside the database sees role 'caretaker'.
 */
export const effectiveRole = (u: { role: string; access?: string | null }): Role =>
  u.role === 'manager' && u.access === 'view_only' ? 'caretaker' : (u.role as Role);

export const isCaretaker = (role: string) => role === 'caretaker';
