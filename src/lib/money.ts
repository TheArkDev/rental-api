import { z } from 'zod';
// API speaks KES (e.g. 15000.50); the DB stores integer cents.
export const kes = z.number().nonnegative().max(1_000_000_000).transform((n) => Math.round(n * 100));
export const toKes = (cents: number | null | undefined) => (cents == null ? null : cents / 100);
