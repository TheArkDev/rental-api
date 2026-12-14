import app from './src/index';
import { runDaily } from './src/lib/invoicing';
import { addDays, today } from './src/lib/dates';
import { addMonths } from './src/lib/notice';
import { makeD1, makeR2 } from './cf';

const DB = makeD1('./migrations');
const FILES = makeR2();
const env: any = { DB, FILES, JWT_SECRET: 'x'.repeat(40), ENVIRONMENT: 'development', MPESA_ENV: 'mock', MPESA_CALLBACK_SECRET: 'cb-secret-0123456789abcdef', PUBLIC_URL: 'http://t' };
const exec: any = { waitUntil() {} };
let fails = 0, n = 0;
const ok = (c: unknown, m: string, extra?: unknown) => { n++; if (!c) { fails++; console.log(`FAIL ${m}`, extra !== undefined ? JSON.stringify(extra).slice(0, 500) : ''); } };

async function api(method: string, path: string, o: { token?: string; json?: unknown; form?: FormData } = {}) {
  const headers: Record<string, string> = {};
  if (o.token) headers.Authorization = `Bearer ${o.token}`;
  let body: any;
  if (o.form) body = o.form; else if (method !== 'GET') { headers['Content-Type'] = 'application/json'; body = JSON.stringify(o.json ?? {}); }
  const res = await app.fetch(new Request(`http://t${path}`, { method, headers, body }), env, exec);
  const ct = res.headers.get('content-type') ?? '';
  return { status: res.status, body: (ct.includes('json') ? await res.json() : await res.text()) as any };
}
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
async function upload(token: string): Promise<string> {
  const f = new FormData(); f.set('file', new File([PNG], 'x.png', { type: 'image/png' }));
  const r = await api('POST', '/api/files', { token, form: f });
  if (r.status !== 201) console.log('upload failed', r.body);
  return r.body.data.key;
}
const T = today();
const start = `${T.slice(0, 8)}01`;

// ---------- setup ----------
let r = await api('POST', '/api/auth/register', { json: { organizationName: 'Palm Rentals', fullName: 'Lana Landlord', phone: '0711999001', password: 'password123' } });
const L = r.body.data.accessToken as string; const orgId = r.body.data.user.organizationId as string;
r = await api('POST', '/api/properties', { token: L, json: { name: 'Palm Court', address: 'Kiambu Rd', units: [
  { unitNumber: 'P1', bedrooms: 2, rentAmount: 10000, depositAmount: 10000, waterMeterNo: 'WM-100', electricityMeterNo: 'EM-555' },
  { unitNumber: 'P2', bedrooms: 1, rentAmount: 8000, depositAmount: 8000 }] } });
ok(r.status === 201, 'property with meter numbers', r.body);
const propId = r.body.data.id;
r = await api('GET', `/api/properties/${propId}/units`, { token: L });
const P1 = r.body.data.find((u: any) => u.unitNumber === 'P1');
ok(P1.waterMeterNo === 'WM-100' && P1.electricityMeterNo === 'EM-555', 'unit exposes water + token meter numbers', P1);

r = await api('PUT', '/api/utilities/settings', { token: L, json: { waterRate: 120.5, waterFixedCharge: 50, waterReadingDay: 1, waterDueDays: 7, utilityDepositPercent: 10 } });
ok(r.status === 200 && r.body.data.waterRate === 120.5, 'water settings saved', r.body);
r = await api('PUT', `/api/garbage/${propId}`, { token: L, json: { providerName: 'CleanCo Ltd', providerPhone: '0700111222', collectionDays: ['Mon', 'Thu'], collectionTime: '7am-10am', fee: 300, billingMode: 'direct', paymentMethod: 'mpesa_paybill', paymentDetails: 'Paybill 123456, account = unit number' } });
ok(r.status === 200 && r.body.data.collectionDays.length === 2, 'garbage service saved', r.body);
r = await api('POST', '/api/charges', { token: L, json: { propertyId: propId, name: 'Security guard', amount: 250.4, frequency: 'monthly' } });
ok(r.status === 201 && r.body.data.amount === 251, 'other charge saved and rounded up (250.4 -> 251)', r.body);
r = await api('POST', '/api/charges', { token: L, json: { propertyId: propId, name: 'Gate key', amount: 500, frequency: 'one_time' } });

// tenant + draft lease
r = await api('POST', '/api/tenants', { token: L, json: { fullName: 'Tina Tenant', phone: '0722999001', nationalId: '30000001' } });
const tenantId = r.body.data.id; const code = r.body.data.devInviteCode;
r = await api('POST', '/api/auth/reset-with-code', { json: { identifier: '0722999001', code, newPassword: 'tenantpass1' } });
const TT = r.body.data.accessToken as string;
r = await api('POST', '/api/leases', { token: L, json: { unitId: P1.id, tenantId, startDate: start, endDate: addDays(start, 364), paymentDay: 1 } });
const leaseId = r.body.data.id;
ok(r.body.data.utilityDepositAmount === 1000, 'utility deposit is 10% of rent (10,000 -> 1,000)', r.body.data);
r = await api('GET', `/api/leases/${leaseId}/charges`, { token: L });
ok(r.body.data.length === 2, 'landlord charges copied onto the lease', r.body);

// ---------- tenant sees the agreement before signing ----------
r = await api('GET', '/api/tenant/lease-agreement', { token: TT });
const ag = r.body.data;
ok(r.status === 200 && ag.otherCharges.length === 2, 'tenant sees other charges before signing', r.body);
ok(ag.electricity.tokenMeterNo === 'EM-555' && ag.water.meterNo === 'WM-100', 'agreement shows both meter numbers', ag);
ok(ag.garbage?.providerName === 'CleanCo Ltd' && ag.garbage.collectionDays.join() === 'Mon,Thu' && ag.garbage.fee === 300 && /Paybill/.test(ag.garbage.paymentInstructions), 'agreement shows garbage collector, days, fee, payment method', ag.garbage);
ok(ag.deposits.utility.amount === 1000 && ag.deposits.utility.refundable && ag.deposits.security.refundable, 'deposits listed as refundable', ag.deposits);
ok(ag.moveIn.total === 10000 + 251 + 500 + 300 + 10000 + 1000, 'move-in cost total is complete', ag.moveIn);
ok(ag.notice.months === 1 && ag.rounding.includes('rounded up'), 'notice + rounding rule stated');

// ---------- first-login onboarding ----------
r = await api('GET', '/api/tenant/dashboard', { token: TT });
ok(r.body.data.onboarding.required === true, 'first login: onboarding required');
r = await api('GET', '/api/tenant/onboarding', { token: TT });
ok(r.body.data.required === true && r.body.data.status === 'pending', 'onboarding pending');
const paper = await upload(TT), idk = await upload(TT), crack = await upload(TT), wphoto = await upload(TT);
const base = { agreed: true, signedPaperKey: paper, idKeys: [idk], noDefects: false, conditionItems: [{ item: 'Bedroom window', description: 'Cracked pane', photoKeys: [crack] }], waterReading: 100, waterPhotoKey: wphoto, electricityReading: 5 };
r = await api('POST', '/api/tenant/onboarding', { token: TT, json: { ...base, agreed: false } });
ok(r.status === 400, 'must accept the agreement');
r = await api('POST', '/api/tenant/onboarding', { token: TT, json: { ...base, waterReading: undefined } });
ok(r.status === 400 && r.body.error.code === 'reading_required', 'water meter reading is required', r.body);
r = await api('POST', '/api/tenant/onboarding', { token: TT, json: { ...base, idKeys: [] } });
ok(r.status === 400, 'ID copy is required');
r = await api('POST', '/api/tenant/onboarding', { token: TT, json: { ...base, conditionItems: [], noDefects: false } });
ok(r.status === 400, 'condition list or "all good" is required');
r = await api('POST', '/api/tenant/onboarding', { token: TT, json: { ...base, idKeys: ['00000000-0000-0000-0000-000000000000/00000000-0000-0000-0000-000000000000/00000000-0000-0000-0000-000000000000.png'] } });
ok(r.status === 400, 'cannot attach somebody else\'s file');
r = await api('POST', '/api/tenant/onboarding', { token: TT, json: base });
ok(r.status === 201 && r.body.data.required === false && r.body.data.status === 'submitted', 'onboarding submitted', r.body);
r = await api('POST', '/api/tenant/onboarding', { token: TT, json: base });
ok(r.status === 409, 'cannot submit twice');
r = await api('GET', `/api/leases/${leaseId}/onboarding`, { token: L });
ok(r.body.data.conditionItems[0].item === 'Bedroom window' && r.body.data.waterReading === 100, 'landlord sees the move-in report', r.body);
r = await api('POST', `/api/leases/${leaseId}/onboarding/review`, { token: L, json: { decision: 'request_changes' } });
ok(r.status === 400, 'asking for changes needs a note');
r = await api('POST', `/api/leases/${leaseId}/onboarding/review`, { token: L, json: { decision: 'request_changes', note: 'ID photo is blurry' } });
r = await api('GET', '/api/tenant/onboarding', { token: TT });
ok(r.body.data.required === true && r.body.data.reviewNote === 'ID photo is blurry', 'popup returns when changes are requested', r.body);
const idk2 = await upload(TT);
r = await api('POST', '/api/tenant/onboarding', { token: TT, json: { ...base, idKeys: [idk2] } });
ok(r.status === 201, 'resubmitted');
r = await api('POST', `/api/leases/${leaseId}/onboarding/review`, { token: L, json: { decision: 'approve' } });
ok(r.body.data.status === 'approved', 'approved');
const moveInReadings = await DB.prepare(`SELECT COUNT(*) AS n FROM meter_readings WHERE lease_id = ? AND source = 'move_in' AND meter_type = 'water'`).bind(leaseId).first();
ok(moveInReadings.n === 1, 're-submission replaced (not duplicated) the move-in reading', moveInReadings);

// ---------- activation: deposit invoice + itemised rent ----------
r = await api('POST', `/api/leases/${leaseId}/activate`, { token: L, json: { depositReceived: true, utilityDepositReceived: false } });
ok(r.status === 200, 'activate', r.body);
r = await api('GET', `/api/invoices?leaseId=${leaseId}`, { token: L });
const invs = r.body.data;
const dep = invs.find((i: any) => i.kind === 'utility_deposit');
const rent = invs.find((i: any) => i.kind === 'rent');
ok(dep && dep.amount === 1000, 'utility deposit billed as an invoice', invs.map((i: any) => i.kind));
ok(rent && rent.items.length === 3 && rent.amount === 10000 + 251 + 500 && rent.items[0].label === 'Rent', 'first rent invoice lists rent + monthly + one-off charges', rent);
r = await api('POST', '/api/payments', { token: L, json: { invoiceId: dep.id, amount: 1000, method: 'cash' } });
r = await api('GET', `/api/leases/${leaseId}`, { token: L });
ok(r.body.data.utilityDepositPaid === 1000, 'paying the deposit invoice marks the utility deposit paid', r.body.data);
r = await api('GET', `/api/payments?leaseId=${leaseId}`, { token: L });
const depPay = r.body.data.find((p: any) => p.kind === 'utility_deposit');
r = await api('GET', `/api/tenant/payments/${depPay.id}/receipt`, { token: TT });
ok(/deposit/i.test(r.body.data.description), 'deposit receipt says what it is for', r.body.data);

// ---------- overpayment auto-apply (with splitting) ----------
// KES 12,000 of unapplied money; the open rent bill (10,751) is the oldest, then the new 1,501 charge
await DB.prepare(`INSERT INTO payments (id, organization_id, invoice_id, lease_id, amount, payment_method, receipt_number, paid_at, kind, notes) VALUES ('cr1', ?, NULL, ?, 1200000, 'mpesa', 'RCP-CR1', ?, 'rent', 'Overpayment')`).bind(orgId, leaseId, new Date().toISOString()).run();
r = await api('POST', '/api/invoices', { token: L, json: { leaseId, amount: 1500.2, dueDate: addDays(T, 5), notes: 'Repair recharge' } });
ok(r.body.data.amount === 1501, '1500.2 rounds up to 1501');
const repairId = r.body.data.id;
r = await api('GET', `/api/invoices/${rent.id}`, { token: L });
ok(r.body.data.status === 'paid' && r.body.data.balance === 0, 'credit paid the oldest bill (rent) in full, splitting the payment', r.body.data);
ok(r.body.data.payments.some((p: any) => /Applied automatically/.test(p.notes ?? '')), 'auto-applied part has its own receipt row', r.body.data.payments);
r = await api('GET', `/api/invoices/${repairId}`, { token: L });
ok(r.body.data.amountPaid === 12000 - 10751 && r.body.data.balance === 1501 - 1249, 'the remainder went to the next bill', r.body.data);
r = await api('GET', '/api/payments/unallocated', { token: L });
ok(r.body.data.length === 0, 'nothing left unapplied', r.body.data);

// ---------- water bill ----------
const firstRun = await runDaily(env, new Date());
ok(firstRun.waterRequests === 1 && firstRun.garbage === 1, 'daily job asks for the water reading and bills garbage', firstRun);
r = await api('GET', '/api/tenant/water', { token: TT });
ok(r.body.data.meterNo === 'WM-100' && r.body.data.awaitingReading?.status === 'awaiting_reading', 'tenant is asked for the water reading and sees the meter number', r.body.data);
r = await api('POST', '/api/tenant/water/readings', { token: TT, json: { reading: 90 } });
ok(r.status === 422 && r.body.error.code === 'reading_lower', 'reading cannot go below the previous one', r.body);
r = await api('POST', '/api/tenant/water/readings', { token: TT, json: { reading: 112.5 } });
ok(r.status === 201 && r.body.data.bill.unitsUsed === 12.5, 'water reading recorded', r.body);
const wInv = (await api('GET', `/api/invoices?leaseId=${leaseId}`, { token: L })).body.data.find((i: any) => i.kind === 'water');
ok(wInv && wInv.amount === 1507 + 50, 'water bill = ceil(12.5 x 120.50 = 1506.25 -> 1507) + 50 fixed', wInv);
r = await api('POST', '/api/tenant/water/readings', { token: TT, json: { reading: 120 } });
ok(r.status === 409, 'one water bill per month');

// ---------- garbage ----------
r = await api('GET', `/api/invoices?leaseId=${leaseId}`, { token: L });
const gInvs = r.body.data.filter((i: any) => i.kind === 'garbage');
ok(gInvs.length >= 1 && gInvs[0].amount === 300, 'monthly garbage invoice created by the daily job', r.body.data.map((i: any) => i.kind));
const again = await runDaily(env, new Date());
ok(again.garbage === 0, 'garbage invoices are idempotent', again);
r = await api('POST', '/api/tenant/payments', { token: TT, json: { invoiceId: gInvs[0].id } });
ok(r.status === 409 && r.body.error.code === 'pay_collector', 'direct-pay garbage cannot be paid through the landlord\'s M-Pesa', r.body);
r = await api('POST', '/api/payments', { token: L, json: { invoiceId: gInvs[0].id, amount: gInvs[0].balance, method: 'mpesa', transactionRef: 'GARB123XYZ' } });
ok(r.status === 201, 'landlord records the collector payment', r.body);
r = await api('GET', `/api/tenant/payments/${r.body.data.payment.id}/receipt`, { token: TT });
ok(/Garbage collection/.test(r.body.data.description) && r.body.data.receiptNumber.startsWith('RCP-'), 'garbage payment generates its own receipt', r.body.data);

// ---------- caretaker: view only ----------
r = await api('POST', '/api/staff', { token: L, json: { fullName: 'Carl Caretaker', phone: '0733999001', role: 'caretaker' } });
ok(r.status === 201 && r.body.data.role === 'caretaker', 'caretaker invited', r.body);
r = await api('POST', '/api/auth/reset-with-code', { json: { identifier: '0733999001', code: r.body.data.devInviteCode, newPassword: 'caretaker12' } });
const C = r.body.data.accessToken as string;
ok(r.body.data.user.role === 'caretaker', 'caretaker logs in with role caretaker', r.body.data.user);
r = await api('GET', '/api/properties', { token: C });
ok(r.status === 200, 'caretaker can view properties');
r = await api('GET', `/api/leases/${leaseId}/agreement`, { token: C });
ok(r.status === 200, 'caretaker can view leases');
r = await api('POST', '/api/properties', { token: C, json: { name: 'Hack', address: 'x' } });
ok(r.status === 403, 'caretaker cannot create', r.body);
r = await api('PATCH', `/api/units/${P1.id}`, { token: C, json: { rentAmount: 1 } });
ok(r.status === 403, 'caretaker cannot edit a unit');
r = await api('POST', '/api/payments', { token: C, json: { invoiceId: rent.id, amount: 10, method: 'cash' } });
ok(r.status === 403, 'caretaker cannot record payments');
r = await api('GET', '/api/reports/income-expense', { token: C });
ok(r.status === 403, 'caretaker cannot see financial reports');
r = await api('GET', '/api/expenses', { token: C });
ok(r.status === 403, 'caretaker cannot see expenses');
r = await api('GET', '/api/messages', { token: C });
ok(r.status === 403, 'caretaker cannot read tenant conversations');
r = await api('GET', '/api/staff', { token: C });
ok(r.status === 403, 'caretaker cannot manage staff');
r = await api('PUT', '/api/utilities/settings', { token: C, json: { waterRate: 1 } });
ok(r.status === 403, 'caretaker cannot change utility rates');
r = await api('GET', `/api/leases/${leaseId}/onboarding`, { token: C });
ok(r.body.data.idKeys.length === 0, 'caretaker never receives the ID copy keys', r.body);
const idFile = `/api/files/${idk2}`; const crackFile = `/api/files/${crack}`;
r = await api('GET', idFile, { token: C });
ok(r.status === 403, 'caretaker cannot open the tenant\'s ID copy');
r = await api('GET', crackFile, { token: C });
ok(r.status === 200, 'caretaker can open condition photos');
r = await api('GET', idFile, { token: L });
ok(r.status === 200, 'landlord can open the ID copy');
// change request
r = await api('POST', '/api/change-requests', { token: C, json: { title: 'Water meter number for P2 is wrong', details: 'Meter on site reads WM-221', entityType: 'unit', entityId: P1.id } });
ok(r.status === 201, 'caretaker sends a change request', r.body);
const crId = r.body.data.id;
r = await api('GET', '/api/change-requests', { token: L });
ok(r.body.data.length === 1 && r.body.data[0].requestedByName === 'Carl Caretaker', 'landlord sees the request');
r = await api('PATCH', `/api/change-requests/${crId}`, { token: C, json: { status: 'done' } });
ok(r.status === 403, 'caretaker cannot resolve their own request');
r = await api('PATCH', `/api/change-requests/${crId}`, { token: L, json: { status: 'done', note: 'Updated' } });
ok(r.status === 200 && r.body.data.status === 'done', 'landlord resolves it');

// ---------- notice to vacate ----------
r = await api('POST', '/api/tenant/lease/notice', { token: TT, json: { vacateDate: addDays(addMonths(T, 1), -1) } });
ok(r.status === 422 && r.body.error.code === 'notice_too_short', 'less than a month is refused', r.body);
const vac = addMonths(T, 1);
r = await api('POST', '/api/tenant/lease/notice', { token: TT, json: { vacateDate: vac, reason: 'Relocating' } });
ok(r.status === 201, 'one month notice accepted', r.body);
r = await api('GET', `/api/leases/${leaseId}`, { token: L });
ok(r.body.data.vacateDate === vac && r.body.data.endDate === vac && r.body.data.noticeDate === T, 'lease now ends on the move-out date', r.body.data);
r = await api('POST', '/api/tenant/lease/notice', { token: TT, json: { vacateDate: addDays(vac, 5) } });
ok(r.status === 409, 'only one notice');
r = await api('GET', '/api/tenant/clearance', { token: TT });
ok(r.body.data.stage === 'awaiting_clearance', 'tenant sees move-out stage', r.body.data);

// ---------- move-out: caretaker clears, landlord refunds ----------
r = await api('GET', `/api/clearances/preview?leaseId=${leaseId}`, { token: C });
ok(r.status === 200 && r.body.data.utilityDepositPaid === 1000, 'caretaker can preview', r.body);
r = await api('POST', '/api/clearances', { token: C, json: { leaseId, waterReading: 100, keysReturned: true } });
ok(r.status === 422 && r.body.error.code === 'reading_lower', 'final water reading cannot be lower', r.body);
r = await api('POST', '/api/clearances', { token: C, json: { leaseId, waterReading: 118.5, electricityReading: 40, keysReturned: true, damages: [{ item: 'Broken tap', cost: 300 }], notes: 'Clean' } });
ok(r.status === 201 && r.body.data.status === 'cleared', 'caretaker clears the unit', r.body);
ok(r.body.data.damagesTotal === 300 && r.body.data.finalWaterCharge === 723, 'damages + final water (6 units x 120.50 = 723) counted', r.body.data);
const x = r.body.data;
r = await api('POST', '/api/clearances', { token: C, json: { leaseId } });
ok(r.status === 409, 'cleared only once');
r = await api('POST', `/api/clearances/${x.id}/refund`, { token: C, json: { method: 'mpesa' } });
ok(r.status === 403, 'caretaker cannot refund');
r = await api('PATCH', `/api/clearances/${x.id}`, { token: L, json: { damages: [{ item: 'Broken tap', cost: 200 }] } });
ok(r.status === 200 && r.body.data.damagesTotal === 200, 'landlord can adjust the damages');
r = await api('POST', `/api/clearances/${x.id}/refund`, { token: L, json: { method: 'mpesa', reference: 'RFND1' } });
ok(r.status === 200 && r.body.data.status === 'refunded', 'refund processed', r.body);
ok(r.body.data.refundAmount > 0 && r.body.data.securityDepositPaid === 10000 && r.body.data.utilityDepositPaid === 1000, 'refund includes both deposits', r.body.data);
r = await api('GET', `/api/leases/${leaseId}`, { token: L });
ok(r.body.data.status === 'terminated', 'lease closed after refund', r.body.data);
r = await api('GET', `/api/units/${P1.id}`, { token: L });
ok(r.body.data.status === 'vacant', 'unit vacant again', r.body.data);
r = await api('POST', `/api/clearances/${x.id}/refund`, { token: L, json: { method: 'mpesa' } });
ok(r.status === 409, 'refund only once');

console.log(`\n${n - fails}/${n} feature checks passed`);
if (fails) process.exit(1);
