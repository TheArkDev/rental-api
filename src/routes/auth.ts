import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv, Env, UserRow } from '../types';
import {
  DUMMY_HASH, hashPassword, randomToken, sha256Hex, signJwt, timingSafeEqual, verifyPassword,
} from '../lib/crypto';
import { badRequest, conflict, unauthorized } from '../lib/errors';
import { normalizeKePhone } from '../lib/phone';
import { validate } from '../lib/validate';
import { audit } from '../lib/audit';
import { requireAuth } from '../middleware/auth';
import { prepareResetInsert, normalizeCode } from '../lib/invite';
import { codeHash, sendResetCode } from '../lib/notify';
import { effectiveRole } from '../lib/roles';

const ACCESS_TTL = 15 * 60;                   // 15 minutes
const REFRESH_TTL_MS = 30 * 24 * 3600 * 1000; // 30 days
const RESET_TTL_MS = 30 * 60 * 1000;          // 30 minutes

const auth = new Hono<AppEnv>();

const passwordSchema = z.string().min(8, 'At least 8 characters').max(128);
const phoneSchema = z.string().transform((v, ctx) => {
  const p = normalizeKePhone(v);
  if (!p) ctx.addIssue({ code: 'custom', message: 'Invalid Kenyan phone number' });
  return p as string;
});

const publicUser = (u: UserRow) => ({
  id: u.id,
  organizationId: u.organization_id,
  role: effectiveRole(u),
  fullName: u.full_name,
  email: u.email,
  phone: u.phone,
  avatarUrl: u.avatar_url,
});

async function issueTokens(env: Env, user: UserRow, device?: string) {
  const sessionId = crypto.randomUUID();
  const secret = randomToken();
  await env.DB.prepare(
    `INSERT INTO sessions (id, user_id, refresh_token_hash, device, expires_at) VALUES (?,?,?,?,?)`,
  )
    .bind(sessionId, user.id, await sha256Hex(secret), device ?? null, new Date(Date.now() + REFRESH_TTL_MS).toISOString())
    .run();
  const accessToken = await signJwt(
    { sub: user.id, org: user.organization_id, role: effectiveRole(user) },
    env.JWT_SECRET,
    ACCESS_TTL,
  );
  return { accessToken, refreshToken: `${sessionId}.${secret}`, expiresIn: ACCESS_TTL };
}

// POST /api/auth/register: creates an organization + its first landlord account.
// Tenants are NOT self-registered; they are invited by staff (Step 3).
auth.post(
  '/register',
  validate(
    'json',
    z.object({
      organizationName: z.string().min(2).max(120),
      fullName: z.string().min(2).max(120),
      email: z.string().email().toLowerCase().optional(),
      phone: phoneSchema,
      password: passwordSchema,
      device: z.string().max(100).optional(),
    }),
  ),
  async (c) => {
    const b = c.req.valid('json');
    const db = c.env.DB;

    const dup = await db
      .prepare('SELECT 1 FROM users WHERE phone = ? OR (email IS NOT NULL AND email = ?) LIMIT 1')
      .bind(b.phone, b.email ?? null)
      .first();
    if (dup) throw conflict('An account with this phone or email already exists', 'account_exists');

    const orgId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const slug = `${b.organizationName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}-${orgId.slice(0, 6)}`;

    await db.batch([
      db.prepare('INSERT INTO organizations (id, name, slug, phone, email) VALUES (?,?,?,?,?)')
        .bind(orgId, b.organizationName, slug, b.phone, b.email ?? null),
      db.prepare(
        `INSERT INTO users (id, organization_id, role, full_name, email, phone, password_hash)
         VALUES (?,?,?,?,?,?,?)`,
      ).bind(userId, orgId, 'landlord', b.fullName, b.email ?? null, b.phone, await hashPassword(b.password)),
    ]);

    const user = (await db.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first<UserRow>())!;
    const tokens = await issueTokens(c.env, user, b.device);
    await audit(c, { orgId, userId, action: 'auth.register', entityType: 'user', entityId: userId });
    return c.json({ data: { user: publicUser(user), ...tokens } }, 201);
  },
);

// POST /api/auth/login: identifier is an email or a phone number
auth.post(
  '/login',
  validate(
    'json',
    z.object({
      identifier: z.string().min(3).max(255),
      password: z.string().min(1).max(128),
      device: z.string().max(100).optional(),
    }),
  ),
  async (c) => {
    const { identifier, password, device } = c.req.valid('json');
    const isEmail = identifier.includes('@');
    const key = isEmail ? identifier.trim().toLowerCase() : normalizeKePhone(identifier);

    const user = key
      ? await c.env.DB
          .prepare(`SELECT * FROM users WHERE ${isEmail ? 'email' : 'phone'} = ? LIMIT 1`)
          .bind(key)
          .first<UserRow>()
      : null;

    // always run a hash to keep timing roughly constant
    const ok = await verifyPassword(password, user?.password_hash ?? DUMMY_HASH);
    if (!user || !ok || !user.is_active) throw unauthorized('Invalid credentials', 'invalid_credentials');

    await c.env.DB.prepare('UPDATE users SET last_login_at = ? WHERE id = ?')
      .bind(new Date().toISOString(), user.id).run();
    const tokens = await issueTokens(c.env, user, device);
    await audit(c, { orgId: user.organization_id, userId: user.id, action: 'auth.login' });
    return c.json({ data: { user: publicUser(user), ...tokens } });
  },
);

// POST /api/auth/refresh: rotates the refresh token; reuse of an old token revokes the session
auth.post(
  '/refresh',
  validate('json', z.object({ refreshToken: z.string().min(10) })),
  async (c) => {
    const { refreshToken } = c.req.valid('json');
    const [sessionId, secret] = refreshToken.split('.');
    if (!sessionId || !secret) throw unauthorized('Invalid refresh token');

    const s = await c.env.DB
      .prepare('SELECT * FROM sessions WHERE id = ? AND revoked_at IS NULL')
      .bind(sessionId)
      .first<{ id: string; user_id: string; refresh_token_hash: string; expires_at: string }>();
    if (!s || s.expires_at < new Date().toISOString()) throw unauthorized('Session expired', 'session_expired');

    if (!timingSafeEqual(await sha256Hex(secret), s.refresh_token_hash)) {
      await c.env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ?')
        .bind(new Date().toISOString(), s.id).run(); // possible token theft
      throw unauthorized('Session revoked', 'session_revoked');
    }

    const user = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(s.user_id).first<UserRow>();
    if (!user || !user.is_active) throw unauthorized('Account disabled');

    const newSecret = randomToken();
    await c.env.DB.prepare('UPDATE sessions SET refresh_token_hash = ?, expires_at = ? WHERE id = ?')
      .bind(await sha256Hex(newSecret), new Date(Date.now() + REFRESH_TTL_MS).toISOString(), s.id)
      .run();
    const accessToken = await signJwt(
      { sub: user.id, org: user.organization_id, role: effectiveRole(user) },
      c.env.JWT_SECRET,
      ACCESS_TTL,
    );
    return c.json({ data: { accessToken, refreshToken: `${s.id}.${newSecret}`, expiresIn: ACCESS_TTL } });
  },
);

// POST /api/auth/logout
auth.post(
  '/logout',
  validate('json', z.object({ refreshToken: z.string().min(10) })),
  async (c) => {
    const [sessionId] = c.req.valid('json').refreshToken.split('.');
    if (sessionId) {
      await c.env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
        .bind(new Date().toISOString(), sessionId).run();
    }
    return c.json({ data: { ok: true } });
  },
);

// GET /api/auth/me
auth.get('/me', requireAuth, async (c) => {
  const user = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?')
    .bind(c.get('user').id).first<UserRow>();
  if (!user || !user.is_active) throw unauthorized('Account disabled');
  const org = user.organization_id
    ? await c.env.DB.prepare('SELECT id, name, phone, email FROM organizations WHERE id = ?').bind(user.organization_id).first()
    : null;
  return c.json({ data: { user: publicUser(user), organization: org } });
});

// PATCH /api/auth/me — name / email (a phone number change would need re-verification, so it is not offered)
auth.patch(
  '/me',
  requireAuth,
  validate('json', z.object({ fullName: z.string().trim().min(2).max(120), email: z.string().email().toLowerCase().nullable() }).partial()),
  async (c) => {
    const b = c.req.valid('json');
    const id = c.get('user').id;
    try {
      await c.env.DB.prepare('UPDATE users SET full_name = COALESCE(?, full_name), email = CASE WHEN ? THEN ? ELSE email END, updated_at = ? WHERE id = ?')
        .bind(b.fullName ?? null, b.email !== undefined ? 1 : 0, b.email ?? null, new Date().toISOString(), id).run();
    } catch (e) {
      if (/UNIQUE/i.test(String((e as Error).message))) throw conflict('That email is already in use', 'account_exists');
      throw e;
    }
    const user = (await c.env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(id).first<UserRow>())!;
    return c.json({ data: { user: publicUser(user) } });
  },
);

// POST /api/auth/change-password — returns fresh tokens because every other session is revoked
auth.post(
  '/change-password',
  requireAuth,
  validate('json', z.object({ currentPassword: z.string().min(1).max(128), newPassword: passwordSchema, device: z.string().max(100).optional() })),
  async (c) => {
    const b = c.req.valid('json');
    const user = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(c.get('user').id).first<UserRow>();
    if (!user || !user.is_active) throw unauthorized('Account disabled');
    if (!(await verifyPassword(b.currentPassword, user.password_hash ?? DUMMY_HASH))) throw unauthorized('Current password is incorrect', 'invalid_credentials');
    const now = new Date().toISOString();
    await c.env.DB.batch([
      c.env.DB.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').bind(await hashPassword(b.newPassword), now, user.id),
      c.env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').bind(now, user.id),
    ]);
    await audit(c, { orgId: user.organization_id, userId: user.id, action: 'auth.password_change' });
    return c.json({ data: { user: publicUser(user), ...(await issueTokens(c.env, user, b.device)) } });
  },
);

// POST /api/auth/forgot-password: always answers the same to avoid account enumeration.
// Sends an 8-character code by SMS (phone) or e-mail. Outside production the token/code are echoed back for development.
auth.post(
  '/forgot-password',
  validate('json', z.object({ identifier: z.string().min(3).max(255) })),
  async (c) => {
    const { identifier } = c.req.valid('json');
    const isEmail = identifier.includes('@');
    const key = isEmail ? identifier.trim().toLowerCase() : normalizeKePhone(identifier);
    let devToken: string | undefined;
    let devCode: string | undefined;

    if (key) {
      const user = await c.env.DB
        .prepare(`SELECT id, phone, email FROM users WHERE ${isEmail ? 'email' : 'phone'} = ? AND is_active = 1`)
        .bind(key).first<{ id: string; phone: string | null; email: string | null }>();
      if (user) {
        const recent = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM password_resets WHERE user_id = ? AND created_at > ?')
          .bind(user.id, new Date(Date.now() - 3600_000).toISOString()).first<{ n: number }>();
        if ((recent?.n ?? 0) < 3) { // at most 3 codes per hour per account
          const reset = await prepareResetInsert(c.env, user.id, RESET_TTL_MS);
          await reset.stmt.run();
          await sendResetCode(c.env, { phone: isEmail ? null : user.phone, email: isEmail ? user.email : null, code: reset.displayCode });
          if (c.env.ENVIRONMENT !== 'production') { devToken = reset.token; devCode = reset.displayCode; }
        }
      }
    }
    return c.json({ data: { message: 'If the account exists, reset instructions have been sent.', devToken, devCode } });
  },
);

// POST /api/auth/reset-with-code: used for password resets AND for first-time activation of invited tenants/managers.
// Five wrong guesses burn a code. On success the user is signed in.
auth.post(
  '/reset-with-code',
  validate('json', z.object({ identifier: z.string().min(3).max(255), code: z.string().min(6).max(12), newPassword: passwordSchema, device: z.string().max(100).optional() })),
  async (c) => {
    const b = c.req.valid('json');
    const isEmail = b.identifier.includes('@');
    const key = isEmail ? b.identifier.trim().toLowerCase() : normalizeKePhone(b.identifier);
    const fail = () => unauthorized('That code is invalid or has expired', 'invalid_code');
    if (!key) throw fail();
    const user = await c.env.DB.prepare(`SELECT * FROM users WHERE ${isEmail ? 'email' : 'phone'} = ? AND is_active = 1`).bind(key).first<UserRow>();
    if (!user) throw fail();
    const now = new Date().toISOString();
    const { results } = await c.env.DB.prepare(
      `SELECT id, code_hash, attempts FROM password_resets WHERE user_id = ? AND used_at IS NULL AND code_hash IS NOT NULL AND expires_at > ? AND attempts < 5 ORDER BY created_at DESC LIMIT 3`,
    ).bind(user.id, now).all<{ id: string; code_hash: string; attempts: number }>();
    const code = normalizeCode(b.code);
    let matched: string | null = null;
    for (const r of results) if (timingSafeEqual(await codeHash(r.id, code), r.code_hash)) matched = r.id;
    if (!matched) {
      if (results.length) {
        await c.env.DB.batch(results.map((r) => c.env.DB.prepare('UPDATE password_resets SET attempts = attempts + 1 WHERE id = ?').bind(r.id)));
      }
      throw fail();
    }
    await c.env.DB.batch([
      c.env.DB.prepare('UPDATE users SET password_hash = ?, updated_at = ?, last_login_at = ? WHERE id = ?').bind(await hashPassword(b.newPassword), now, now, user.id),
      c.env.DB.prepare('UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL').bind(now, user.id),
      c.env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').bind(now, user.id),
    ]);
    await audit(c, { orgId: user.organization_id, userId: user.id, action: 'auth.password_reset_code' });
    return c.json({ data: { user: publicUser(user), ...(await issueTokens(c.env, user, b.device)) } });
  },
);

// POST /api/auth/reset-password
auth.post(
  '/reset-password',
  validate('json', z.object({ token: z.string().min(10), newPassword: passwordSchema })),
  async (c) => {
    const { token, newPassword } = c.req.valid('json');
    const [id, secret] = token.split('.');
    if (!id || !secret) throw badRequest('Invalid or expired token', 'invalid_token');

    const r = await c.env.DB
      .prepare('SELECT * FROM password_resets WHERE id = ? AND used_at IS NULL')
      .bind(id).first<{ id: string; user_id: string; token_hash: string; expires_at: string }>();
    const now = new Date().toISOString();
    if (!r || r.expires_at < now || !timingSafeEqual(await sha256Hex(secret), r.token_hash)) {
      throw badRequest('Invalid or expired token', 'invalid_token');
    }

    await c.env.DB.batch([
      c.env.DB.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
        .bind(await hashPassword(newPassword), now, r.user_id),
      c.env.DB.prepare('UPDATE password_resets SET used_at = ? WHERE id = ?').bind(now, r.id),
      c.env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
        .bind(now, r.user_id),
    ]);
    await audit(c, { userId: r.user_id, action: 'auth.password_reset' });
    return c.json({ data: { ok: true } });
  },
);

export default auth;
