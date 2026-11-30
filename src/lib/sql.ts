import { z } from 'zod';
// Builds "col = ?, col2 = ?" from an object, skipping undefined. Keys come from code, never from user input.
export function buildSet(fields: Record<string, unknown>) {
  const entries = Object.entries(fields).filter(([, v]) => v !== undefined);
  if (!entries.length) return null;
  return {
    sql: entries.map(([k]) => `${k} = ?`).join(', '),
    values: entries.map(([, v]) => v as string | number | null),
  };
}
export const isUnique = (e: unknown) => e instanceof Error && /UNIQUE constraint/i.test(e.message);
export const nowIso = () => new Date().toISOString();
export const pageQuery = () =>
  z.object({
    limit: z.coerce.number().int().min(1).max(100).default(50),
    offset: z.coerce.number().int().min(0).default(0),
    q: z.string().max(100).optional(),
  });
