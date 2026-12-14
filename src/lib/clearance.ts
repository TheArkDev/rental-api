// Move-out: the caretaker clears the unit, then the landlord refunds the deposits less what is owed.
import type { Env } from '../types';
import { ceilKes, toKes } from './money';
import { creditBalance } from './credits';
import { getUtilitySettings, lastReading } from './utilities';

export type Damage = { item: string; cost: number };           // cost in cents

export const clearanceDto = (x: any) => x && ({
  id: x.id, leaseId: x.lease_id, status: x.status, vacateDate: x.vacate_date, waterReading: x.water_reading, electricityReading: x.electricity_reading,
  keysReturned: !!x.keys_returned, damages: (JSON.parse(x.damages ?? '[]') as Damage[]).map((d) => ({ item: d.item, cost: toKes(d.cost) })),
  damagesTotal: toKes(x.damages_total), finalWaterCharge: toKes(x.final_water_charge), outstanding: toKes(x.outstanding), creditBalance: toKes(x.credit_balance),
  securityDepositPaid: toKes(x.security_deposit_paid), utilityDepositPaid: toKes(x.utility_deposit_paid),
  refundAmount: toKes(x.refund_amount), amountOwed: toKes(x.amount_owed), notes: x.notes, clearedAt: x.cleared_at,
  refundedAt: x.refunded_at, refundMethod: x.refund_method, refundReference: x.refund_reference,
  ...(x.unit_number !== undefined && { unitNumber: x.unit_number, propertyName: x.property_name, tenantName: x.tenant_name }),
});

/** Water used since the last reading, billed at the property's rate (no fixed charge for the partial month). */
export async function finalWaterCharge(env: Env, lease: { organization_id: string; unit_id: string }, propertyId: string, reading: number | null): Promise<number> {
  if (reading == null) return 0;
  const prev = await lastReading(env, lease.unit_id, 'water');
  if (!prev || reading <= prev.reading) return 0;
  const s = await getUtilitySettings(env, lease.organization_id, propertyId);
  return ceilKes((reading - prev.reading) * s.waterRate);
}

export async function openBalance(env: Env, leaseId: string): Promise<number> {
  const r = await env.DB.prepare(
    `SELECT COALESCE(SUM(total_amount - amount_paid), 0) AS n FROM invoices
     WHERE lease_id = ? AND status IN ('pending','partial','overdue') AND amount_paid < total_amount AND kind != 'utility_deposit'`,
  ).bind(leaseId).first<{ n: number }>();
  return r?.n ?? 0;
}

/**
 * What the tenant gets back: deposits paid (+ any overpayment never applied) minus damages, the final water bill and
 * unpaid bills. If the deductions are larger, `owed` is what the tenant still has to pay.
 */
export async function settlement(env: Env, lease: any, o: { damagesTotal: number; finalWater: number }) {
  const credit = await creditBalance(env, lease.id);
  const outstanding = await openBalance(env, lease.id);
  const gross = lease.deposit_paid + lease.utility_deposit_paid + credit;
  const deductions = o.damagesTotal + o.finalWater + outstanding;
  return {
    securityPaid: lease.deposit_paid, utilityPaid: lease.utility_deposit_paid, credit, outstanding,
    refund: Math.max(0, gross - deductions), owed: Math.max(0, deductions - gross),
  };
}
