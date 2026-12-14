// The lease agreement as the tenant sees it BEFORE signing: every cost, deposit, meter, the garbage service and the notice rule.
import type { Env } from '../types';
import { billingPeriods, periodAmount } from './billing';
import { ceilKes, toKes } from './money';
import { getUtilitySettings, utilityDto } from './utilities';
import { garbageDto, getGarbageService, paymentInstructions } from './garbage';
import { notFound } from './errors';

export const NOTICE_MONTHS = 1;
export const NOTICE_TEXT = 'To end this lease the tenant gives one full month\'s notice through the app and vacates on or after the date they choose. After the move-out check by the caretaker, the security and the electricity & water deposits are refunded, less any damage, unpaid bills and the final water bill.';

export const chargeDto = (c: any) => ({ id: c.id, name: c.name, description: c.description, amount: toKes(c.amount), frequency: c.frequency, propertyId: c.property_id, unitId: c.unit_id, isActive: c.is_active === undefined ? undefined : !!c.is_active });

export const onboardingDto = (o: any) => o && ({
  id: o.id, leaseId: o.lease_id, status: o.status, agreedAt: o.agreed_at, signedPaperKey: o.signed_paper_key,
  idKeys: JSON.parse(o.id_keys ?? '[]'), noDefects: !!o.no_defects, conditionItems: JSON.parse(o.condition_items ?? '[]'),
  waterReading: o.water_reading, waterPhotoKey: o.water_photo_key, electricityReading: o.electricity_reading, electricityPhotoKey: o.electricity_photo_key,
  submittedAt: o.submitted_at, reviewedAt: o.reviewed_at, reviewNote: o.review_note,
});

export async function buildAgreement(env: Env, leaseId: string, orgId: string) {
  const l = await env.DB.prepare(
    `SELECT l.*, un.unit_number, un.floor, un.bedrooms, un.bathrooms, un.water_meter_no, un.electricity_meter_no, un.property_id,
            p.name AS property_name, p.address, p.city, o.name AS org_name, o.phone AS org_phone, o.email AS org_email,
            tu.full_name AS tenant_name, tu.phone AS tenant_phone, tn.national_id
     FROM leases l JOIN units un ON un.id = l.unit_id JOIN properties p ON p.id = un.property_id JOIN organizations o ON o.id = l.organization_id
     JOIN tenants tn ON tn.id = l.tenant_id LEFT JOIN users tu ON tu.id = tn.user_id
     WHERE l.id = ? AND l.organization_id = ?`,
  ).bind(leaseId, orgId).first<any>();
  if (!l) throw notFound('Lease not found');

  const [{ results: charges }, settings, garbage, rule, onboarding] = await Promise.all([
    env.DB.prepare('SELECT * FROM lease_charges WHERE lease_id = ? ORDER BY frequency DESC, name').bind(leaseId).all<any>(),
    getUtilitySettings(env, orgId, l.property_id),
    getGarbageService(env, l.property_id),
    env.DB.prepare(
      `SELECT * FROM late_fee_rules WHERE organization_id = ? AND is_active = 1 AND (property_id = ? OR property_id IS NULL) ORDER BY (property_id IS NULL) ASC LIMIT 1`,
    ).bind(orgId, l.property_id).first<any>(),
    env.DB.prepare('SELECT * FROM lease_onboarding WHERE lease_id = ?').bind(leaseId).first<any>(),
  ]);

  // what has to be paid to move in
  const first = billingPeriods({ startDate: l.start_date, endDate: l.end_date, paymentDay: l.payment_day }, { after: null, through: l.start_date, max: 1 })[0];
  const factor = first?.factor ?? 1;
  const lines: { label: string; amount: number; note?: string }[] = [{ label: first && factor < 1 ? `First rent (${first.days} days)` : 'First month\'s rent', amount: periodAmount(l.rent_amount, factor) }];
  for (const c of charges) lines.push({ label: c.name, amount: c.frequency === 'monthly' ? periodAmount(c.amount, factor) : ceilKes(c.amount), note: c.frequency === 'monthly' ? 'monthly' : 'one-off' });
  if (garbage && garbage.fee > 0) lines.push({ label: `Garbage collection (${garbage.provider_name})`, amount: ceilKes(garbage.fee), note: 'monthly' });
  if (l.deposit_amount > 0) lines.push({ label: 'Security deposit', amount: l.deposit_amount, note: 'refundable' });
  if (l.utility_deposit_amount > 0) lines.push({ label: 'Electricity & water deposit', amount: l.utility_deposit_amount, note: 'refundable' });
  const moveInTotal = lines.reduce((a, x) => a + x.amount, 0);

  return {
    lease: {
      id: l.id, status: l.status, startDate: l.start_date, endDate: l.end_date, paymentDay: l.payment_day, rentAmount: toKes(l.rent_amount),
      terms: l.terms, signedAt: l.signed_at, noticeDate: l.notice_date, vacateDate: l.vacate_date,
    },
    landlord: { name: l.org_name, phone: l.org_phone, email: l.org_email },
    tenant: { name: l.tenant_name, phone: l.tenant_phone, nationalId: l.national_id },
    property: { id: l.property_id, name: l.property_name, address: l.address, city: l.city },
    unit: { id: l.unit_id, number: l.unit_number, floor: l.floor, bedrooms: l.bedrooms, bathrooms: l.bathrooms },
    deposits: {
      security: { amount: toKes(l.deposit_amount), paid: toKes(l.deposit_paid), refundable: true },
      utility: { percent: settings.utilityDepositPercent, amount: toKes(l.utility_deposit_amount), paid: toKes(l.utility_deposit_paid), refundable: true, note: `${settings.utilityDepositPercent}% of the monthly rent, paid once, refunded after the caretaker clears the unit when you move out.` },
    },
    otherCharges: charges.map((c) => ({ name: c.name, description: c.description, amount: toKes(c.amount), frequency: c.frequency })),
    electricity: { tokenMeterNo: l.electricity_meter_no ?? null, note: 'Prepaid token meter: you buy your own tokens for this meter number.' },
    water: { meterNo: l.water_meter_no ?? null, ...utilityDto(settings), billed: settings.waterRate > 0 || settings.waterFixedCharge > 0,
      note: 'Each month you record the reading of this meter in the app; the bill is the units used since the last reading.' },
    garbage: garbage ? { ...garbageDto(garbage), paymentInstructions: paymentInstructions(garbage), receipt: 'Every payment produces a receipt in the app.' } : null,
    lateFee: rule ? { graceDays: rule.grace_days, type: rule.fee_type, value: rule.fee_type === 'flat' ? toKes(rule.fee_value) : rule.fee_value / 100, maxFee: rule.max_fee == null ? null : toKes(rule.max_fee) } : null,
    rounding: 'Amounts you pay are rounded up to the next whole shilling.',
    notice: { months: NOTICE_MONTHS, text: NOTICE_TEXT },
    moveIn: { lines: lines.map((x) => ({ ...x, amount: toKes(x.amount) })), total: toKes(moveInTotal) },
    requirements: ['Signed copy of this lease (paper signature)', 'Copy of your national ID', 'Anything in the house that is broken or not in good condition', 'Water meter reading on the day you move in'],
    onboarding: onboardingDto(onboarding),
  };
}
