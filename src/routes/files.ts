import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../types';
import { validate } from '../lib/validate';
import { signJwt } from '../lib/crypto';
import { badRequest, forbidden, notFound } from '../lib/errors';
import { anyMemberGuard, userOf } from '../lib/ctx';
import { ALLOWED_TYPES, canReadFile, fileUrl, MAX_FILE_BYTES, newFileKey, sniffMatches } from '../lib/storage';

const r = new Hono<AppEnv>();
r.use('*', anyMemberGuard);

// POST /api/files (multipart/form-data, field "file") -> { key, url }. The key is then attached to a record
// (maintenance photos, documents, messages) which makes the file visible to the right people.
r.post('/', async (c) => {
  const u = userOf(c);
  const body = await c.req.parseBody();
  const f = body['file'];
  if (!(f instanceof File)) throw badRequest('Attach a file in the "file" field', 'no_file');
  const ext = ALLOWED_TYPES[f.type];
  if (!ext) throw badRequest('Unsupported file type. Use JPG, PNG, WebP, HEIC, MP4 or PDF.', 'unsupported_type');
  if (f.size > MAX_FILE_BYTES) throw badRequest('File is too large (15 MB maximum)', 'file_too_large');
  const bytes = new Uint8Array(await f.arrayBuffer());
  if (!sniffMatches(f.type, bytes)) throw badRequest('The file content does not match its type', 'type_mismatch');
  const key = newFileKey(u.orgId as string, u.id, ext);
  await c.env.FILES.put(key, bytes, { httpMetadata: { contentType: f.type }, customMetadata: { name: (f.name || 'upload').slice(0, 120) } });
  return c.json({ data: { key, url: fileUrl(key), name: f.name, size: bytes.byteLength, mime: f.type } }, 201);
});

// POST /api/files/link { key } -> short-lived public URL, so a phone browser / PDF viewer can open a file without an auth header
r.post('/link', validate('json', z.object({ key: z.string().min(10) })), async (c) => {
  const u = userOf(c);
  const { key } = c.req.valid('json');
  if (!(await canReadFile(c.env, u, key))) throw forbidden('You cannot access this file');
  const token = await signJwt({ pur: 'file', sub: key, org: u.orgId }, c.env.JWT_SECRET, 600);
  const base = (c.env.PUBLIC_URL ?? new URL(c.req.url).origin).replace(/\/$/, '');
  return c.json({ data: { url: `${base}/api/shared/file/${token}`, expiresInSeconds: 600 } });
});

// GET /api/files/:orgId/:userId/:name
r.get('/:a/:b/:name', async (c) => {
  const key = `${c.req.param('a')}/${c.req.param('b')}/${c.req.param('name')}`;
  if (!(await canReadFile(c.env, userOf(c), key))) throw forbidden('You cannot access this file');
  const obj = await c.env.FILES.get(key);
  if (!obj) throw notFound('File not found');
  return new Response(obj.body, {
    headers: {
      'Content-Type': obj.httpMetadata?.contentType ?? 'application/octet-stream',
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': 'inline',
    },
  });
});

export default r;
