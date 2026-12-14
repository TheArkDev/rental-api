import type { Env } from '../types';
import { sha256Hex } from './crypto';

type NotifyInput = {
  userId: string;
  title: string;
  body?: string;
  type: string;
  data?: Record<string, unknown>;
  /** also send the body as an SMS (needs Africa's Talking secrets; silently skipped otherwise) */
  sms?: boolean;
  /** if set, the same dedupe key is only ever delivered once to this user */
  dedupe?: string;
};

const APP = (env: Env) => env.APP_NAME ?? 'RentApp';

export async function sendSms(env: Env, phone254: string, message: string): Promise<boolean> {
  if (!env.AT_USERNAME || !env.AT_API_KEY) {
    console.log(`[sms:disabled] to=${phone254} :: ${message}`);
    return false;
  }
  try {
    const host = env.AT_USERNAME === 'sandbox' ? 'api.sandbox.africastalking.com' : 'api.africastalking.com';
    const form = new URLSearchParams({ username: env.AT_USERNAME, to: `+${phone254}`, message });
    if (env.AT_SENDER_ID) form.set('from', env.AT_SENDER_ID);
    const res = await fetch(`https://${host}/version1/messaging`, {
      method: 'POST',
      headers: { apiKey: env.AT_API_KEY, Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
    });
    if (!res.ok) console.error('sms failed', res.status, await res.text());
    return res.ok;
  } catch (e) {
    console.error('sms error', e);
    return false;
  }
}

export async function sendEmail(env: Env, to: string, subject: string, text: string): Promise<boolean> {
  if (!env.RESEND_API_KEY || !env.MAIL_FROM) {
    console.log(`[email:disabled] to=${to} :: ${subject}`);
    return false;
  }
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.MAIL_FROM, to: [to], subject, text }),
    });
    if (!res.ok) console.error('email failed', res.status, await res.text());
    return res.ok;
  } catch (e) {
    console.error('email error', e);
    return false;
  }
}

/** In-app notification (+ optional SMS). Never throws: a failed notification must not fail the business action. */
export async function notifyUser(env: Env, n: NotifyInput): Promise<boolean> {
  try {
    const data = { ...(n.data ?? {}), ...(n.dedupe ? { dedupe: n.dedupe } : {}) };
    if (n.dedupe) {
      const seen = await env.DB.prepare('SELECT 1 FROM notifications WHERE user_id = ? AND type = ? AND data LIKE ? LIMIT 1')
        .bind(n.userId, n.type, `%"dedupe":${JSON.stringify(n.dedupe)}%`).first();
      if (seen) return false;
    }
    await env.DB.prepare('INSERT INTO notifications (id, user_id, title, body, type, data) VALUES (?,?,?,?,?,?)')
      .bind(crypto.randomUUID(), n.userId, n.title, n.body ?? null, n.type, JSON.stringify(data)).run();
    if (n.sms) {
      const u = await env.DB.prepare('SELECT phone FROM users WHERE id = ? AND is_active = 1').bind(n.userId).first<{ phone: string | null }>();
      if (u?.phone) await sendSms(env, u.phone, `${APP(env)}: ${n.title}${n.body ? ` - ${n.body}` : ''}`.slice(0, 300));
    }
    return true;
  } catch (e) {
    console.error('notify failed', e);
    return false;
  }
}

/** Notify every active landlord/manager of an organization. */
export async function notifyStaff(env: Env, orgId: string, n: Omit<NotifyInput, 'userId'>): Promise<void> {
  try {
    const { results } = await env.DB.prepare(
      `SELECT id FROM users WHERE organization_id = ? AND role IN ('landlord','manager') AND is_active = 1`,
    ).bind(orgId).all<{ id: string }>();
    for (const u of results) await notifyUser(env, { ...n, userId: u.id, dedupe: n.dedupe ? `${n.dedupe}:${u.id}` : undefined });
  } catch (e) {
    console.error('notifyStaff failed', e);
  }
}

/** Landlords and full-access managers only (not view-only caretakers): used for requests that need a decision. */
export async function notifyOwners(env: Env, orgId: string, n: Omit<NotifyInput, 'userId'>): Promise<void> {
  try {
    const { results } = await env.DB.prepare(
      `SELECT id FROM users WHERE organization_id = ? AND role IN ('landlord','manager') AND access = 'full' AND is_active = 1`,
    ).bind(orgId).all<{ id: string }>();
    for (const u of results) await notifyUser(env, { ...n, userId: u.id, dedupe: n.dedupe ? `${n.dedupe}:${u.id}` : undefined });
  } catch (e) {
    console.error('notifyOwners failed', e);
  }
}

/** Message sent to a freshly invited user (tenant or manager) with their one-time code. */
export async function sendInvite(env: Env, o: { phone: string; name: string; orgName: string; code: string }) {
  const msg = `Hi ${o.name.split(' ')[0]}, ${o.orgName} invited you to ${APP(env)}. Open the app > "I have an invite code" and enter ${o.phone} with code ${o.code}. Valid 7 days.`;
  return sendSms(env, o.phone, msg);
}

export async function sendResetCode(env: Env, o: { phone?: string | null; email?: string | null; code: string }) {
  const text = `${APP(env)} password reset code: ${o.code}. It expires in 30 minutes. If you did not request this, ignore this message.`;
  if (o.phone) await sendSms(env, o.phone, text);
  else if (o.email) await sendEmail(env, o.email, `${APP(env)} password reset`, text);
}

export const codeHash = (resetId: string, code: string) => sha256Hex(`${resetId}:${code.toUpperCase().replace(/[^A-Z0-9]/g, '')}`);
