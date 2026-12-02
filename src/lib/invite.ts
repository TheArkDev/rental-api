import type { Env } from '../types';
import { randomToken, sha256Hex } from './crypto';
import { randomCode } from './billing';
import { codeHash } from './notify';

export const formatCode = (c: string) => `${c.slice(0, 4)}-${c.slice(4)}`;
export const normalizeCode = (c: string) => c.toUpperCase().replace(/[^A-Z0-9]/g, '');

/**
 * Prepares (does not run) the INSERT for a one-time credential: a long token (`id.secret`, usable with
 * POST /auth/reset-password) and an 8-character code for SMS (POST /auth/reset-with-code).
 */
export async function prepareResetInsert(env: Env, userId: string, ttlMs: number) {
  const id = crypto.randomUUID();
  const secret = randomToken();
  const code = randomCode(8);
  const stmt = env.DB.prepare('INSERT INTO password_resets (id, user_id, token_hash, code_hash, expires_at) VALUES (?,?,?,?,?)')
    .bind(id, userId, await sha256Hex(secret), await codeHash(id, code), new Date(Date.now() + ttlMs).toISOString());
  return { stmt, token: `${id}.${secret}`, code, displayCode: formatCode(code) };
}
