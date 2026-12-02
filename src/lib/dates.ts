import { z } from 'zod';

const EAT_OFFSET_MS = 3 * 3600 * 1000; // Africa/Nairobi is UTC+3 all year (no DST)
const DAY_MS = 86_400_000;

/** YYYY-MM-DD that is also a real calendar date. */
export const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine((s) => new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s, 'Invalid date');

/** Today's date in Nairobi. Business rules (due dates, late fees) follow local time, not UTC. */
export const today = (now: Date = new Date()): string =>
  new Date(now.getTime() + EAT_OFFSET_MS).toISOString().slice(0, 10);

const utc = (iso: string) => new Date(`${iso}T00:00:00Z`);

export function addDays(iso: string, n: number): string {
  const d = utc(iso);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** a - b in whole days */
export const diffDays = (a: string, b: string): number => Math.round((utc(a).getTime() - utc(b).getTime()) / DAY_MS);

export const daysInMonth = (year: number, month1: number): number => new Date(Date.UTC(year, month1, 0)).getUTCDate();

/** 'YYYY-MM' for an ISO date */
export const monthOf = (iso: string) => iso.slice(0, 7);

/** 'YYYY-MM' shifted by n months */
export function addMonthsYm(ym: string, n: number): string {
  const y = Number(ym.slice(0, 4));
  const m = Number(ym.slice(5, 7)) - 1 + n;
  const yy = y + Math.floor(m / 12);
  const mm = ((m % 12) + 12) % 12;
  return `${yy}-${String(mm + 1).padStart(2, '0')}`;
}

export const monthRegex = /^\d{4}-(0[1-9]|1[0-2])$/;
export const isoMonth = z.string().regex(monthRegex, 'Use YYYY-MM');
