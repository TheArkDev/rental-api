// Utility settings, the 10% electricity & water deposit, meter readings and monthly water bills.
import type { Env } from '../types';
import { addDays, diffDays, today as todayOf } from './dates';
import { newInvoiceNumber } from './billing';
import { applyCredits } from './credits';
import { ceilKes, toKes } from './money';
import { notifyUser } from './notify';
import { conflict, notFound, unprocessable } from './errors';

export type UtilitySettings = {
  propertyId: string | null;
  waterRate: number;            // cents per unit
  waterFixedCharge: number;     // cents per bill
  waterReadingDay: number;
  waterDueDays: number;
  utilityDepositPercent: number;
};

export const DEFAULT_UTILITY: UtilitySettings = { propertyId: null, waterRate: 0, waterFixedCharge: 0, waterReadingDay: 25, waterDueDays: 7, utilityDepositPercent: 10 };

export const utilityDto = (s: UtilitySettings) => ({
  propertyId: s.propertyId, waterRate: toKes(s.waterRate), waterFixedCharge: toKes(s.waterFixedCharge),
  waterReadingDay: s.waterReadingDay, waterDueDays: s.waterDueDays, utilityDepositPercent: s.utilityDepositPercent,
});

/** The property's own settings if it has any, otherwise the organization default, otherwise the built-in defaults. */
export async function getUtilitySettings(env: Env, orgId: string, propertyId: string | null): Promise<UtilitySettings> {
  const r = await env.DB.prepare(
    `SELECT * FROM utility_settings WHERE organization_id = ? AND (property_id = ? OR property_id IS NULL)
     ORDER BY (property_id IS NULL) ASC LIMIT 1`,
  ).bind(orgId, propertyId).first<any>();
  if (!r) return { ...DEFAULT_UTILITY };
  return {
    propertyId: r.property_id, waterRate: r.water_rate, waterFixedCharge: r.water_fixed_charge,
    waterReadingDay: r.water_reading_day, waterDueDays: r.water_due_days, utilityDepositPercent: r.utility_deposit_percent,
  };
}

/** Electricity & water deposit: `percent` of the monthly rent (rent 1,000 at 10% -> 100), rounded up to a whole shilling. */
export const utilityDeposit = (rentCents: number, percent: number): number => ceilKes((rentCents * percent) / 100);

const round3 = (n: number) => Math.round(n * 1000) / 1000;

export async function lastReading(env: Env, unitId: string, type: 'water' | 'electricity') {
  return env.DB.prepare(
    `SELECT reading, reading_date FROM meter_readings WHERE unit_id = ? AND meter_type = ?
     ORDER BY reading_date DESC, created_at DESC, rowid DESC LIMIT 1`,
  ).bind(unitId, type).first<{ reading: number; reading_date: string }>();
}

export function insertReading(env: Env, o: {
  orgId: string; unitId: string; leaseId: string | null; type: 'water' | 'electricity'; meterNo: string | null;
  reading: number; date: string; photoKey?: string | null; source: 'move_in' | 'tenant' | 'staff' | 'move_out'; by: string | null;
}) {
  return env.DB.prepare(
    `INSERT INTO meter_readings (id, organization_id, unit_id, lease_id, meter_type, meter_no, reading, reading_date, photo_key, source, recorded_by)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  ).bind(crypto.randomUUID(), o.orgId, o.unitId, o.leaseId, o.type, o.meterNo, o.reading, o.date, o.photoKey ?? null, o.source, o.by);
}

export const waterBillDto = (b: any) => ({
  id: b.id, leaseId: b.lease_id, unitId: b.unit_id, period: b.period, meterNo: b.meter_no, status: b.status,
  previousReading: b.previous_reading, currentReading: b.current_reading, unitsUsed: b.units_used,
  rate: b.rate == null ? null : toKes(b.rate), fixedCharge: b.fixed_charge == null ? null : toKes(b.fixed_charge),
  amount: b.amount == null ? null : toKes(b.amount), invoiceId: b.invoice_id, requestedAt: b.requested_at, submittedAt: b.submitted_at,
  ...(b.unit_number !== undefined && { unitNumber: b.unit_number, propertyName: b.property_name, tenantName: b.tenant_name }),
});

type LeaseUnit = { id: string; organization_id: string; unit_id: string; unit_number: string; water_meter_no: string | null; property_id: string; tenant_user: string | null; status: string };

async function leaseUnit(env: Env, leaseId: string, orgId: string): Promise<LeaseUnit> {
  const l = await env.DB.prepare(
    `SELECT l.id, l.organization_id, l.unit_id, l.status, un.unit_number, un.water_meter_no, un.property_id, t.user_id AS tenant_user
     FROM leases l JOIN units un ON un.id = l.unit_id JOIN tenants t ON t.id = l.tenant_id
     WHERE l.id = ? AND l.organization_id = ?`,
  ).bind(leaseId, orgId).first<LeaseUnit>();
  if (!l) throw notFound('Lease not found');
  return l;
}

/**
 * Records a water meter reading and bills the usage since the previous reading. The very first reading of a meter has
 * nothing to compare with, so it only becomes the baseline. The bill is an ordinary invoice (kind 'water'), so it can be
 * paid by M-Pesa and produces a receipt like everything else.
 */
export async function submitWaterReading(env: Env, o: {
  orgId: string; leaseId: string; reading: number; photoKey?: string | null; source: 'tenant' | 'staff'; by: string | null; date?: string;
}) {
  const lu = await leaseUnit(env, o.leaseId, o.orgId);
  if (!['active', 'renewed'].includes(lu.status)) throw conflict('This lease is not active', 'lease_not_active');
  const date = o.date ?? todayOf();
  const period = date.slice(0, 7);
  const existing = await env.DB.prepare('SELECT * FROM water_bills WHERE lease_id = ? AND period = ?').bind(o.leaseId, period).first<any>();
  if (existing && existing.status !== 'awaiting_reading') throw conflict('The water reading for this month has already been recorded', 'already_billed');

  const prev = await lastReading(env, lu.unit_id, 'water');
  if (prev && o.reading < prev.reading) throw unprocessable(`The reading cannot be lower than the previous one (${prev.reading})`, 'reading_lower');
  const s = await getUtilitySettings(env, o.orgId, lu.property_id);
  const nowIso = new Date().toISOString();
  const billId = existing?.id ?? crypto.randomUUID();
  const reading = insertReading(env, { orgId: o.orgId, unitId: lu.unit_id, leaseId: o.leaseId, type: 'water', meterNo: lu.water_meter_no, reading: o.reading, date, photoKey: o.photoKey, source: o.source, by: o.by });

  let units = 0; let amount = 0; let invoiceId: string | null = null; let status: 'billed' | 'baseline' = 'baseline';
  const stmts: D1PreparedStatement[] = [reading];
  if (prev) {
    status = 'billed';
    units = round3(o.reading - prev.reading);
    const items = [{ label: `Water: ${units} units at KES ${toKes(s.waterRate)}`, amount: ceilKes(units * s.waterRate) }];
    if (s.waterFixedCharge > 0) items.push({ label: 'Fixed water charge', amount: ceilKes(s.waterFixedCharge) });
    amount = items.reduce((a, i) => a + i.amount, 0);
    if (amount > 0) {
      invoiceId = crypto.randomUUID();
      const due = addDays(date, s.waterDueDays);
      stmts.unshift(env.DB.prepare(
        `INSERT INTO invoices (id, organization_id, lease_id, invoice_number, amount, due_date, status, notes, kind, items, ref)
         VALUES (?,?,?,?,?,?, 'pending', ?, 'water', ?, ?)`,
      ).bind(invoiceId, o.orgId, o.leaseId, newInvoiceNumber(due), amount, due,
        `Water ${period}: meter ${lu.water_meter_no ?? '-'}, ${prev.reading} to ${o.reading}`, JSON.stringify(items), `water:${period}`));
    }
  }
  const vals = [prev?.reading ?? null, o.reading, units, s.waterRate, s.waterFixedCharge, amount, invoiceId, nowIso];
  stmts.push(existing
    ? env.DB.prepare(`UPDATE water_bills SET status = ?, meter_no = ?, previous_reading = ?, current_reading = ?, units_used = ?, rate = ?, fixed_charge = ?, amount = ?, invoice_id = ?, submitted_at = ? WHERE id = ?`)
        .bind(status, lu.water_meter_no, ...vals, billId)
    : env.DB.prepare(`INSERT INTO water_bills (id, organization_id, lease_id, unit_id, period, meter_no, status, previous_reading, current_reading, units_used, rate, fixed_charge, amount, invoice_id, submitted_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(billId, o.orgId, o.leaseId, lu.unit_id, period, lu.water_meter_no, status, ...vals));
  try {
    await env.DB.batch(stmts);
  } catch (e) {
    if (/UNIQUE/i.test(String((e as Error).message))) throw conflict('The water reading for this month has already been recorded', 'already_billed');
    throw e;
  }
  if (invoiceId) await applyCredits(env, o.leaseId).catch((e) => console.error('applyCredits failed', e));
  if (lu.tenant_user) {
    await notifyUser(env, {
      userId: lu.tenant_user, type: 'invoice', title: invoiceId ? 'Water bill ready' : 'Water reading recorded',
      body: invoiceId ? `${units} units used on meter ${lu.water_meter_no ?? ''}: KES ${toKes(amount).toLocaleString('en-KE')}` : 'Your meter reading was saved as the starting point for future bills.',
      data: { waterBillId: billId }, sms: !!invoiceId,
    });
  }
  const bill = await env.DB.prepare('SELECT * FROM water_bills WHERE id = ?').bind(billId).first<any>();
  return { bill: waterBillDto(bill), invoiceId };
}

/**
 * Daily job: from each property's reading day onwards, ask every tenant with a water meter to record this month's reading,
 * and nudge them (3, 7 and 10 days later) until they do. Idempotent.
 */
export async function requestWaterReadings(env: Env, todayStr: string): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT l.id AS lease_id, l.organization_id, un.id AS unit_id, un.water_meter_no, un.property_id, un.unit_number, t.user_id AS tenant_user
     FROM leases l JOIN units un ON un.id = l.unit_id JOIN tenants t ON t.id = l.tenant_id
     WHERE l.status = 'active' AND un.water_meter_no IS NOT NULL AND un.water_meter_no != '' AND (l.vacate_date IS NULL OR l.vacate_date >= ?)`,
  ).bind(todayStr).all<any>();
  const period = todayStr.slice(0, 7);
  let created = 0;
  for (const l of results) {
    const s = await getUtilitySettings(env, l.organization_id, l.property_id);
    if (s.waterRate <= 0 && s.waterFixedCharge <= 0) continue;                 // water is not billed for this property
    if (Number(todayStr.slice(8, 10)) < s.waterReadingDay) continue;
    const id = crypto.randomUUID();
    const ins = await env.DB.prepare(
      `INSERT OR IGNORE INTO water_bills (id, organization_id, lease_id, unit_id, period, meter_no, requested_at) VALUES (?,?,?,?,?,?,?)`,
    ).bind(id, l.organization_id, l.lease_id, l.unit_id, period, l.water_meter_no, new Date().toISOString()).run();
    if (ins.meta.changes === 1) {
      created++;
      if (l.tenant_user) {
        await notifyUser(env, {
          userId: l.tenant_user, type: 'water_reading', title: 'Record your water meter reading',
          body: `Please read water meter ${l.water_meter_no} (unit ${l.unit_number}) and enter it in the app so your bill can be sent.`, data: { waterBillId: id }, sms: true,
        });
      }
    }
  }
  const { results: waiting } = await env.DB.prepare(
    `SELECT b.id, b.meter_no, b.requested_at, t.user_id AS tenant_user FROM water_bills b JOIN leases l ON l.id = b.lease_id JOIN tenants t ON t.id = l.tenant_id
     WHERE b.status = 'awaiting_reading' AND l.status = 'active' AND b.period = ?`,
  ).bind(period).all<any>();
  for (const w of waiting) {
    const d = diffDays(todayStr, w.requested_at.slice(0, 10));
    if (![3, 7, 10].includes(d) || !w.tenant_user) continue;
    await notifyUser(env, { userId: w.tenant_user, type: 'water_reading', title: 'Water reading still needed', body: `Please enter the reading for water meter ${w.meter_no}.`, data: { waterBillId: w.id }, sms: d >= 7, dedupe: `water:${w.id}:d${d}` });
  }
  return created;
}
