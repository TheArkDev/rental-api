import { z } from 'zod';

// All money is stored as INTEGER cents (KES 15,000.00 = 1500000). The API speaks whole KES numbers.
export const toCents = (v: number): number => Math.round(v * 100);
export const toKes = (cents: number | null | undefined): number => Math.round(cents ?? 0) / 100;
export const toKesOrNull = (cents: number | null | undefined): number | null =>
  cents == null ? null : Math.round(cents) / 100;

/** Zod: KES amount from the client (e.g. 15000 or 15000.5) -> integer cents. */
export const kes = z.number().finite().min(0).max(1_000_000_000).transform(toCents);
export const kesPositive = z.number().finite().positive().max(1_000_000_000).transform(toCents);

/**
 * Amounts a tenant has to pay are always rounded UP to a whole shilling (200.321 -> 201). Rounding to nearest would
 * drop anything under 50 cents on every bill, which adds up to real money over many tenants and months.
 */
export const ceilKes = (cents: number): number => Math.ceil(Math.round(cents * 1000) / 1000 / 100) * 100;
