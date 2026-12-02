import { z } from 'zod';

export const nowIso = (): string => new Date().toISOString();

/**
 * Builds "col = ?, col2 = ?" from an object, skipping `undefined` values (null is written as NULL).
 * Column names are validated so callers can never inject SQL through a key.
 */
export function buildSet(fields: Record<string, unknown>): { sql: string; values: unknown[] } | null {
  const entries = Object.entries(fields).filter(([, v]) => v !== undefined);
  if (!entries.length) return null;
  for (const [k] of entries) if (!/^[a-z_][a-z0-9_]*$/.test(k)) throw new Error(`Bad column name: ${k}`);
  return { sql: entries.map(([k]) => `${k} = ?`).join(', '), values: entries.map(([, v]) => v) };
}

const msg = (e: unknown) => String((e as { message?: string } | undefined)?.message ?? e);

export const isUnique = (e: unknown): boolean => /UNIQUE constraint failed/i.test(msg(e));
/** True when the violated unique constraint mentions `needle` (e.g. 'invoices.invoice_number'). */
export const isUniqueOn = (e: unknown, needle: string): boolean => isUnique(e) && msg(e).includes(needle);

export const pageQuery = () =>
  z.object({
    limit: z.coerce.number().int().min(1).max(100).default(50),
    offset: z.coerce.number().int().min(0).default(0),
    q: z.string().trim().max(100).optional(),
  });

/** Escape % and _ so user search text is matched literally by LIKE ... ESCAPE '\'. */
export const likeParam = (q?: string | null): string | null =>
  q ? `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null;
