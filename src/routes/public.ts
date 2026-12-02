// Unauthenticated endpoints. Kept in their own router so no auth middleware can leak onto them.
import { Hono } from 'hono';
import type { AppEnv } from '../types';
import { callbackSecretOk, handleStkCallback, parseStkCallback } from '../lib/mpesa';
import { verifyJwt } from '../lib/crypto';
import { isFileKey } from '../lib/storage';
import { loadReceipt, readReceiptToken, renderReceiptHtml } from '../lib/receipt';

const r = new Hono<AppEnv>();

// POST /api/mpesa/callback/:secret — Daraja posts the STK result here. Always answer 200 so Safaricom does not retry forever.
r.post('/mpesa/callback/:secret', async (c) => {
  const ack = { ResultCode: 0, ResultDesc: 'Accepted' };
  if (!callbackSecretOk(c.env, c.req.param('secret'))) return c.json({ ResultCode: 1, ResultDesc: 'Rejected' }, 403);
  try {
    const cb = parseStkCallback(await c.req.json());
    if (cb) await handleStkCallback(c.env, cb);
  } catch (e) {
    console.error('mpesa callback error', e);
  }
  return c.json(ack);
});

// GET /api/receipts/:token — printable HTML receipt behind a 15 minute signed link
r.get('/receipts/:token', async (c) => {
  const t = await readReceiptToken(c.env, c.req.param('token'));
  const rc = t ? await loadReceipt(c.env, t.paymentId, t.orgId) : null;
  if (!rc) return c.html('<h3>This receipt link is invalid or has expired.</h3>', 404);
  return c.html(renderReceiptHtml(rc));
});

// GET /api/shared/file/:token — streams a file behind a 10 minute signed link (see POST /api/files/link)
r.get('/shared/file/:token', async (c) => {
  const claims = await verifyJwt<{ pur?: string; sub: string; org: string }>(c.req.param('token'), c.env.JWT_SECRET);
  if (!claims || claims.pur !== 'file' || !isFileKey(claims.sub) || !claims.sub.startsWith(`${claims.org}/`)) return c.html('<h3>This link is invalid or has expired.</h3>', 404);
  const obj = await c.env.FILES.get(claims.sub);
  if (!obj) return c.html('<h3>File not found.</h3>', 404);
  return new Response(obj.body, {
    headers: { 'Content-Type': obj.httpMetadata?.contentType ?? 'application/octet-stream', 'Cache-Control': 'private, max-age=600', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline' },
  });
});

export default r;
