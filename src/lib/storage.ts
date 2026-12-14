import type { Env, AuthUser } from '../types';
import { badRequest, forbidden } from './errors';

export const MAX_FILE_BYTES = 15 * 1024 * 1024;
export const ALLOWED_TYPES: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic',
  'application/pdf': 'pdf', 'video/mp4': 'mp4',
};

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const KEY_RE = new RegExp(`^${UUID}/${UUID}/${UUID}\\.[a-z0-9]{2,4}$`);

/** Object key = `${orgId}/${uploaderUserId}/${uuid}.${ext}`; the key doubles as the URL path under /api/files. */
export const newFileKey = (orgId: string, userId: string, ext: string) => `${orgId}/${userId}/${crypto.randomUUID()}.${ext}`;
export const isFileKey = (k: unknown): k is string => typeof k === 'string' && KEY_RE.test(k);
export const fileUrl = (key: string) => `/api/files/${key}`;
export const fileUrls = (json: string | null | undefined): string[] => {
  try { return (JSON.parse(json ?? '[]') as string[]).map(fileUrl); } catch { return []; }
};

/** Keys a user wants to attach to a record must be files they uploaded themselves and that really exist. */
export async function assertOwnUploads(env: Env, user: AuthUser, keys: string[]) {
  for (const k of keys) {
    if (!isFileKey(k) || !k.startsWith(`${user.orgId}/${user.id}/`)) throw badRequest('Invalid file reference', 'invalid_file');
    if (!(await env.FILES.head(k))) throw badRequest('File not found. Upload it first.', 'file_missing');
  }
}

/** Whether `user` may download `key`. */
export async function canReadFile(env: Env, user: AuthUser, key: string): Promise<boolean> {
  if (!isFileKey(key) || !user.orgId || !key.startsWith(`${user.orgId}/`)) return false;
  if (user.role === 'landlord' || user.role === 'manager') return true;
  if (user.role === 'caretaker') {
    // view-only staff may see photos, meter pictures and the lease paper, but never a copy of a tenant's national ID
    const isId = await env.DB.prepare(
      `SELECT 1 WHERE EXISTS (SELECT 1 FROM documents WHERE file_key = ?1 AND related_type = 'id')
          OR EXISTS (SELECT 1 FROM lease_onboarding WHERE id_keys LIKE ?2)`,
    ).bind(key, `%${key}%`).first();
    return !isId;
  }
  if (user.role !== 'tenant') return false;
  if (key.split('/')[1] === user.id) return true; // their own upload
  const t = await env.DB.prepare('SELECT id FROM tenants WHERE user_id = ?').bind(user.id).first<{ id: string }>();
  if (!t) return false;
  const hit = await env.DB.prepare(
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM documents WHERE file_key = ?1 AND tenant_id = ?2)
        OR EXISTS (SELECT 1 FROM maintenance_requests WHERE tenant_id = ?2 AND photos LIKE ?3)
        OR EXISTS (SELECT 1 FROM leases WHERE tenant_id = ?2 AND document_key = ?1)`,
  ).bind(key, t.id, `%${key}%`).first();
  return !!hit;
}

export function requireTenantCtx(t: unknown) {
  if (!t) throw forbidden('No tenant profile on this account');
}

/** Cheap magic-byte check so a renamed .exe/.html cannot be stored as "image/jpeg". */
export function sniffMatches(mime: string, b: Uint8Array): boolean {
  const at = (i: number, ...v: number[]) => v.every((x, k) => b[i + k] === x);
  switch (mime) {
    case 'image/jpeg': return at(0, 0xff, 0xd8, 0xff);
    case 'image/png': return at(0, 0x89, 0x50, 0x4e, 0x47);
    case 'application/pdf': return at(0, 0x25, 0x50, 0x44, 0x46);
    case 'image/webp': return at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50);
    case 'image/heic':
    case 'video/mp4': return at(4, 0x66, 0x74, 0x79, 0x70); // 'ftyp'
    default: return false;
  }
}
