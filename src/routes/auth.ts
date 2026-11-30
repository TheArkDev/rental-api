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
  role: u.role,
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
    { sub: user.id, org: user.organization_id, role: user.role },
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
      { sub: user.id, org: user.organization_id, role: user.role },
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
  return c.json({ data: { user: publicUser(user) } });
});

// POST /api/auth/forgot-password: always answers the same to avoid account enumeration.
// SMS delivery (Africa's Talking) is wired in Step 9; outside production the token is returned.
auth.post(
  '/forgot-password',
  validate('json', z.object({ identifier: z.string().min(3).max(255) })),
  async (c) => {
    const { identifier } = c.req.valid('json');
    const isEmail = identifier.includes('@');
    const key = isEmail ? identifier.trim().toLowerCase() : normalizeKePhone(identifier);
    let devToken: string | undefined;

    if (key) {
      const user = await c.env.DB
        .prepare(`SELECT id FROM users WHERE ${isEmail ? 'email' : 'phone'} = ? AND is_active = 1`)
        .bind(key).first<{ id: string }>();
      if (user) {
        const id = crypto.randomUUID();
        const secret = randomToken();
        await c.env.DB.prepare('INSERT INTO password_resets (id, user_id, token_hash, expires_at) VALUES (?,?,?,?)')
          .bind(id, user.id, await sha256Hex(secret), new Date(Date.now() + RESET_TTL_MS).toISOString()).run();
        if (c.env.ENVIRONMENT !== 'production') devToken = `${id}.${secret}`;
        // TODO(Step 9): send SMS/email containing `${id}.${secret}`
      }
    }
    return c.json({ data: { message: 'If the account exists, reset instructions have been sent.', devToken } });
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
