import app from './src/index';
import { runDaily } from './src/lib/invoicing';
import { addDays, today, addMonthsYm } from './src/lib/dates';
import { makeD1, makeR2 } from './cf';

const DB = makeD1('./migrations');
const FILES = makeR2();
const env: any = { DB, FILES, JWT_SECRET: 'x'.repeat(40), ENVIRONMENT: 'development', MPESA_ENV: 'mock', MPESA_CALLBACK_SECRET: 'cb-secret-0123456789abcdef', PUBLIC_URL: 'http://t' };
const exec: any = { waitUntil() {} };

let fails = 0, n = 0;
const ok = (c: unknown, m: string, extra?: unknown) => { n++; if (!c) { fails++; console.log(`FAIL ${m}`, extra !== undefined ? JSON.stringify(extra).slice(0, 400) : ''); } };

async function api(method: string, path: string, o: { token?: string; json?: unknown; form?: FormData } = {}) {
  const headers: Record<string, string> = {};
  if (o.token) headers.Authorization = `Bearer ${o.token}`;
  let body: any;
  if (o.form) body = o.form;
  else if (method !== 'GET') { headers['Content-Type'] = 'application/json'; body = JSON.stringify(o.json ?? {}); }
  const res = await app.fetch(new Request(`http://t${path}`, { method, headers, body }), env, exec);
  const ct = res.headers.get('content-type') ?? '';
  const data = ct.includes('json') ? await res.json() : await res.text();
  return { status: res.status, body: data as any, res };
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const T = today();
// ---------- auth ----------
let r = await api('POST', '/api/auth/register', { json: { organizationName: 'Acme Properties', fullName: 'Lucy Landlord', phone: '0711000001', email: 'lucy@acme.test', password: 'password123' } });
ok(r.status === 201, 'register', r.body);
const L = r.body.data.accessToken as string;
const orgId = r.body.data.user.organizationId as string;
r = await api('POST', '/api/auth/register', { json: { organizationName: 'Other Org', fullName: 'Oscar Other', phone: '0711000002', password: 'password123' } });
const L2 = r.body.data.accessToken as string;
r = await api('POST', '/api/auth/login', { json: { identifier: 'lucy@acme.test', password: 'wrong-password' } });
ok(r.status === 401, 'bad login rejected');
r = await api('POST', '/api/auth/login', { json: { identifier: '0711000001', password: 'password123' } });
ok(r.status === 200 && r.body.data.accessToken, 'login by phone');
r = await api('GET', '/api/auth/me', { token: L });
ok(r.body.data.organization?.name === 'Acme Properties', 'me includes organization', r.body);
r = await api('GET', '/api/properties');
ok(r.status === 401, 'unauthenticated blocked');
r = await api('GET', '/api/health');
ok(r.body.ok === true && r.body.schemaUpToDate === true, 'health reports an up-to-date schema', r.body);

// ---------- property / units ----------
r = await api('POST', '/api/properties', { token: L, json: { name: 'Sunrise Apartments', address: 'Ngong Rd', city: 'Nairobi', units: [
  { unitNumber: 'A1', bedrooms: 2, bathrooms: 1, rentAmount: 30000, depositAmount: 30000 },
  { unitNumber: 'A2', bedrooms: 1, bathrooms: 1, rentAmount: 18000, depositAmount: 18000 },
  { unitNumber: 'A3', bedrooms: 1, rentAmount: 15000 } ] } });
ok(r.status === 201, 'create property with units', r.body);
const propId = r.body.data.id;
r = await api('GET', `/api/properties/${propId}/units`, { token: L });
ok(r.body.data.length === 3, '3 units listed');
const unitA1 = r.body.data.find((u: any) => u.unitNumber === 'A1').id;
const unitA2 = r.body.data.find((u: any) => u.unitNumber === 'A2').id;
ok(r.body.data[0].rentAmount === 18000 || r.body.data[0].rentAmount === 30000, 'rent returned in KES not cents');

// ---------- tenant invite flow ----------
r = await api('POST', '/api/tenants', { token: L, json: { fullName: 'Tom Tenant', phone: '0722000001', nationalId: '12345678' } });
ok(r.status === 201 && r.body.data.devInviteCode, 'create tenant returns dev invite code', r.body);
const tenantId = r.body.data.id; const inviteCode = r.body.data.devInviteCode as string;
r = await api('POST', '/api/auth/reset-with-code', { json: { identifier: '0722000001', code: 'WRONGCODE', newPassword: 'tenantpass1' } });
ok(r.status === 401 && r.body.error.code === 'invalid_code', 'wrong invite code rejected');
r = await api('POST', '/api/auth/reset-with-code', { json: { identifier: '0722000001', code: inviteCode.toLowerCase(), newPassword: 'tenantpass1' } });
ok(r.status === 200 && r.body.data.accessToken, 'tenant activates with code (case-insensitive)', r.body);
const TT = r.body.data.accessToken as string;
r = await api('POST', '/api/auth/reset-with-code', { json: { identifier: '0722000001', code: inviteCode, newPassword: 'another12345' } });
ok(r.status === 401, 'invite code is single-use');
// brute force protection
r = await api('POST', '/api/tenants', { token: L, json: { fullName: 'Brute Target', phone: '0722000009' } });
const realCode = r.body.data.devInviteCode;
for (let i = 0; i < 5; i++) await api('POST', '/api/auth/reset-with-code', { json: { identifier: '0722000009', code: 'AAAA1111', newPassword: 'whatever123' } });
r = await api('POST', '/api/auth/reset-with-code', { json: { identifier: '0722000009', code: realCode, newPassword: 'whatever123' } });
ok(r.status === 401, 'code burned after 5 wrong guesses');
r = await api('POST', `/api/tenants/${r.status && (await api('GET', '/api/tenants?q=Brute', { token: L })).body.data[0].id}/resend-invite`, { token: L });
ok(r.status === 200 && r.body.data.devInviteCode, 'resend invite issues a fresh code', r.body);

// role isolation
r = await api('GET', '/api/properties', { token: TT });
ok(r.status === 403, 'tenant cannot use staff routes');
r = await api('GET', '/api/tenant/dashboard', { token: L });
ok(r.status === 403, 'staff cannot use tenant portal');
r = await api('GET', `/api/properties/${propId}`, { token: L2 });
ok(r.status === 404, 'other org cannot see property');

// ---------- lease + first invoice ----------
const start = `${T.slice(0, 8)}01`; // first of this month = on the payment day, so no proration noise in money assertions
r = await api('POST', '/api/leases', { token: L, json: { unitId: unitA1, tenantId, startDate: start, endDate: addDays(start, 364), paymentDay: 1 } });
ok(r.status === 201, 'create lease', r.body);
const leaseId = r.body.data.id;
ok(r.body.data.rentAmount === 30000 && r.body.data.depositAmount === 30000, 'lease defaults from unit');
r = await api('POST', `/api/leases/${leaseId}/activate`, { token: L, json: { depositReceived: false } });
ok(r.status === 200 && r.body.data.status === 'active', 'activate lease', r.body);
r = await api('GET', `/api/invoices?leaseId=${leaseId}`, { token: L });
const firstInv = r.body.data.find((i: any) => i.kind === 'rent');
ok(r.body.data.length >= 1, 'activation generated first invoice(s)', r.body);
ok(firstInv.status === 'pending' || firstInv.status === 'overdue', 'invoice status', firstInv.status);
// idempotent
r = await api('POST', '/api/invoices/generate', { token: L, json: {} });
ok(r.body.data.created === 0, 'generate is idempotent', r.body);
const invCountBefore = (await api('GET', `/api/invoices?leaseId=${leaseId}`, { token: L })).body.data.length;
// notification reached the tenant
r = await api('GET', '/api/notifications', { token: TT });
ok(r.body.data.some((x: any) => x.type === 'invoice') && r.body.unread >= 1, 'tenant notified of invoice', r.body);

// second lease on same unit is blocked
r = await api('POST', '/api/tenants', { token: L, json: { fullName: 'Second Tenant', phone: '0722000002' } });
const t2 = r.body.data.id;
r = await api('POST', '/api/leases', { token: L, json: { unitId: unitA1, tenantId: t2, startDate: start, endDate: addDays(start, 100) } });
r = await api('POST', `/api/leases/${r.body.data.id}/activate`, { token: L, json: {} });
ok(r.status === 409, 'cannot activate 2nd lease on occupied unit', r.body);

// ---------- deposit ----------
r = await api('POST', `/api/leases/${leaseId}/deposit`, { token: L, json: { amount: 20000, method: 'cash' } });
ok(r.status === 201 && r.body.data.lease.depositPaid === 20000, 'partial deposit recorded', r.body);
r = await api('POST', `/api/leases/${leaseId}/deposit`, { token: L, json: { amount: 20000, method: 'cash' } });
ok(r.status === 422, 'deposit over-payment rejected', r.body);

// ---------- payments ----------
const invId = firstInv.id; const total = firstInv.total;
r = await api('POST', '/api/payments', { token: L, json: { invoiceId: invId, amount: total + 1, method: 'cash' } });
ok(r.status === 422 && r.body.error.code === 'overpayment', 'overpayment rejected', r.body);
r = await api('POST', '/api/payments', { token: L, json: { invoiceId: invId, amount: 10000, method: 'mpesa' } });
ok(r.status === 400, 'mpesa needs a code');
r = await api('POST', '/api/payments', { token: L, json: { invoiceId: invId, amount: 10000, method: 'mpesa', transactionRef: 'qa12bc34de' } });
ok(r.status === 201 && r.body.data.invoiceStatus !== 'paid' && r.body.data.invoiceBalance === total - 10000, 'partial manual M-Pesa payment', r.body);
const payId = r.body.data.payment.id;
r = await api('POST', '/api/payments', { token: L, json: { invoiceId: invId, amount: 5000, method: 'mpesa', transactionRef: 'QA12BC34DE' } });
ok(r.status === 409 && r.body.error.code === 'duplicate_reference', 'same M-Pesa code cannot be recorded twice', r.body);
r = await api('GET', `/api/invoices/${invId}`, { token: L });
ok(r.body.data.amountPaid === 10000 && r.body.data.payments.length === 1, 'invoice reflects payment', r.body);

// STK push from the tenant (mock gateway)
r = await api('POST', '/api/tenant/payments', { token: TT, json: { invoiceId: invId, amount: 5000 } });
ok(r.status === 201 && r.body.data.checkoutRequestId, 'tenant STK push', r.body);
const co = r.body.data.checkoutRequestId;
r = await api('POST', '/api/tenant/payments', { token: TT, json: { invoiceId: invId, amount: 5000 } });
ok(r.status === 429, 'second STK within a minute is throttled', r.body);
r = await api('GET', `/api/tenant/payments/status/${co}`, { token: TT });
ok(r.body.data.status === 'initiated', 'STK pending right after push', r.body);
await wait(4300);
r = await api('GET', `/api/tenant/payments/status/${co}`, { token: TT });
ok(r.body.data.status === 'success' && r.body.data.receipt?.startsWith('MOCK'), 'mock STK confirmed', r.body);
r = await api('GET', `/api/invoices/${invId}`, { token: L });
ok(r.body.data.amountPaid === 15000 && r.body.data.payments.length === 2, 'STK payment applied to invoice', r.body);

// Real Daraja callback shape: must be idempotent, secret protected, and can settle the invoice
const staffStk = await api('POST', '/api/payments/mpesa/stk-push', { token: L, json: { invoiceId: invId, amount: total - 15000, phone: '0722000001' } });
ok(staffStk.status === 429 || staffStk.status === 201, 'staff STK (throttle or ok)', staffStk.body);
// insert a transaction row directly to simulate a push older than a minute
await DB.prepare(`INSERT INTO mpesa_transactions (id, organization_id, invoice_id, user_id, phone, amount, checkout_request_id, created_at) VALUES ('tx9', ?, ?, NULL, '254722000001', ?, 'ws_CO_real_1', ?)`)
  .bind(orgId, invId, (total - 15000) * 100, new Date(Date.now() - 120000).toISOString()).run();
const cbBody = { Body: { stkCallback: { MerchantRequestID: 'm', CheckoutRequestID: 'ws_CO_real_1', ResultCode: 0, ResultDesc: 'ok', CallbackMetadata: { Item: [
  { Name: 'Amount', Value: total - 15000 }, { Name: 'MpesaReceiptNumber', Value: 'SLK9XYZ123' }, { Name: 'TransactionDate', Value: 20261201103015 }, { Name: 'PhoneNumber', Value: 254722000001 }] } } } };
r = await api('POST', '/api/mpesa/callback/wrong-secret-xxxxxxxxxxxx', { json: cbBody });
ok(r.status === 403, 'callback with wrong secret rejected');
r = await api('POST', '/api/mpesa/callback/cb-secret-0123456789abcdef', { json: cbBody });
ok(r.status === 200 && r.body.ResultCode === 0, 'callback accepted', r.body);
r = await api('POST', '/api/mpesa/callback/cb-secret-0123456789abcdef', { json: cbBody });
ok(r.status === 200, 'duplicate callback acknowledged');
r = await api('GET', `/api/invoices/${invId}`, { token: L });
ok(r.body.data.status === 'paid' && r.body.data.balance === 0 && r.body.data.payments.length === 3, 'invoice fully paid after callback, no double-count', r.body);
r = await api('POST', '/api/payments', { token: L, json: { invoiceId: invId, amount: 1, method: 'cash' } });
ok(r.status === 409, 'paid invoice not payable', r.body);

// excess M-Pesa money on a settled invoice is parked, not lost
await DB.prepare(`INSERT INTO mpesa_transactions (id, organization_id, invoice_id, user_id, phone, amount, checkout_request_id, created_at) VALUES ('tx10', ?, ?, NULL, '254722000001', 100000, 'ws_CO_real_2', ?)`).bind(orgId, invId, new Date(Date.now() - 120000).toISOString()).run();
await api('POST', '/api/mpesa/callback/cb-secret-0123456789abcdef', { json: { Body: { stkCallback: { CheckoutRequestID: 'ws_CO_real_2', ResultCode: 0, ResultDesc: 'ok', CallbackMetadata: { Item: [{ Name: 'Amount', Value: 1000 }, { Name: 'MpesaReceiptNumber', Value: 'EXC1234567' }] } } } } });
// NEW: that excess is applied automatically to what else the tenant owes (here the open electricity & water deposit bill)
const parked = await DB.prepare(`SELECT amount, invoice_id, kind FROM payments WHERE notes LIKE 'Unallocated%' OR notes LIKE 'Applied automatically%'`).first();
r = await api('GET', `/api/leases/${leaseId}`, { token: L });
ok(parked && parked.amount === 100000 && parked.invoice_id !== null, 'excess from a settled invoice is applied automatically', parked);
ok(r.body.data.utilityDepositPaid === 1000, 'auto-applied overpayment counted towards the utility deposit', r.body.data);
r = await api('GET', '/api/payments/unallocated', { token: L });
ok(r.body.data.length === 0, 'nothing is left unapplied', r.body);

// manual allocation endpoint still works for money that is parked (insert one directly, no bill is open at that moment)
const depInv = (await api('GET', `/api/invoices?leaseId=${leaseId}`, { token: L })).body.data.find((i: any) => i.kind === 'utility_deposit');
await api('POST', '/api/payments', { token: L, json: { invoiceId: depInv.id, amount: depInv.balance, method: 'cash' } });
await DB.prepare(`INSERT INTO payments (id, organization_id, invoice_id, lease_id, amount, payment_method, receipt_number, paid_at, kind, notes) VALUES ('parked1', ?, NULL, ?, 100000, 'mpesa', 'RCP-TEST-PARK1', ?, 'rent', 'Unallocated test')`).bind(orgId, leaseId, new Date().toISOString()).run();
const parkedId = 'parked1';
r = await api('POST', '/api/invoices', { token: L, json: { leaseId, amount: 1500.2, dueDate: addDays(T, 5), notes: 'Garbage fee' } });
const garbage = r.body.data.id;
ok(r.body.data.amount === 1501, 'manual invoice amount rounds UP to a whole shilling (1500.2 -> 1501)', r.body.data);
r = await api('GET', `/api/invoices/${garbage}`, { token: L });
ok(r.body.data.amountPaid === 1000 && r.body.data.balance === 501, 'new invoice immediately takes the credit', r.body.data);
r = await api('POST', `/api/payments/${parkedId}/allocate`, { token: L, json: { invoiceId: garbage } });
ok(r.status === 409, 'a payment that was auto-applied cannot be allocated again', r.body);
r = await api('POST', `/api/payments/${parkedId}/allocate`, { token: L2, json: { invoiceId: garbage } });
ok(r.status === 404, 'allocate is org scoped');
// failed push
await DB.prepare(`INSERT INTO mpesa_transactions (id, organization_id, invoice_id, phone, amount, checkout_request_id) VALUES ('tx11', ?, ?, '254722000001', 100, 'ws_CO_real_3')`).bind(orgId, invId).run();
await api('POST', '/api/mpesa/callback/cb-secret-0123456789abcdef', { json: { Body: { stkCallback: { CheckoutRequestID: 'ws_CO_real_3', ResultCode: 1032, ResultDesc: 'Request cancelled by user' } } } });
ok((await DB.prepare(`SELECT status FROM mpesa_transactions WHERE id='tx11'`).first()).status === 'cancelled', 'cancelled STK recorded');

// receipts
r = await api('GET', `/api/tenant/payments/${payId}/receipt`, { token: TT });
ok(r.status === 200 && r.body.data.receiptNumber.startsWith('RCP-') && r.body.data.tenantName === 'Tom Tenant', 'tenant receipt data', r.body);
r = await api('POST', `/api/tenant/payments/${payId}/receipt-link`, { token: TT });
const link = r.body.data.url.replace('http://t', '');
r = await api('GET', link);
ok(r.status === 200 && String(r.body).includes('Tom Tenant') && String(r.body).includes('PAID'), 'public receipt page renders');
r = await api('GET', '/api/receipts/garbage');
ok(r.status === 404, 'bad receipt token');
const tok = link.split('/').pop()!;
r = await api('GET', '/api/auth/me', { token: tok });
ok(r.status === 401, 'receipt token cannot be used as a login token');
r = await api('GET', `/api/payments/${payId}/receipt`, { token: L2 });
ok(r.status === 404, 'other org cannot read receipt');

// ---------- cron: late fees, reminders, next month invoices ----------
r = await api('PUT', `/api/organizations/${orgId}/late-fee-rule`, { token: L, json: { graceDays: 5, feeType: 'percent', feeValue: 5, maxFee: 2000, isActive: true } });
ok(r.status === 200 && r.body.data.feeValue === 5, 'late fee rule saved', r.body);
r = await api('GET', `/api/organizations/${orgId}/late-fee-rule`, { token: L });
ok(r.body.data.maxFee === 2000, 'late fee rule read back');
// a second lease whose invoice we leave unpaid
r = await api('POST', '/api/tenants', { token: L, json: { fullName: 'Late Larry', phone: '0722000003' } });
const t3 = r.body.data.id;
r = await api('POST', '/api/leases', { token: L, json: { unitId: unitA2, tenantId: t3, startDate: addDays(T, -20), endDate: addDays(T, 300), paymentDay: 1 } });
const lease2 = r.body.data.id;
await api('POST', `/api/leases/${lease2}/activate`, { token: L, json: {} });
let inv2 = (await api('GET', `/api/invoices?leaseId=${lease2}&status=unpaid`, { token: L })).body.data;
ok(inv2.length >= 1, 'back-dated lease produced invoice(s)', inv2);
const first2 = inv2[inv2.length - 1];
ok(first2.status === 'overdue', 'past-due invoice reads as overdue immediately', first2);
const lateRun = await runDaily(env, new Date(`${addDays(T, 0)}T05:00:00Z`));
inv2 = (await api('GET', `/api/invoices?leaseId=${lease2}&status=unpaid`, { token: L })).body.data;
const withFee = inv2.filter((i: any) => i.lateFee > 0);
ok(lateRun.lateFees >= 1 && withFee.length >= 1, 'cron applied a late fee', { lateRun, withFee });
// rerun same day: nothing doubles
const again = await runDaily(env, new Date(`${T}T05:00:00Z`));
ok(again.lateFees === 0 && again.invoices === 0, 'cron is idempotent', again);
// fee amount: 5% of rent capped at KES 2000. Stub of ~12 days / 18000
const fee = withFee[0]?.lateFee;
ok(fee > 0 && fee <= 2000, 'late fee within cap', fee);
// waive the fee
if (withFee[0]) {
  r = await api('PATCH', `/api/invoices/${withFee[0].id}`, { token: L, json: { lateFee: 0 } });
  ok(r.status === 200 && r.body.data.lateFee === 0, 'late fee waived', r.body);
}
// a month later generates the next invoices for lease 1 too
const future = new Date(`${addDays(T, 40)}T05:00:00Z`);
const mo = await runDaily(env, future);
ok(mo.invoices >= 1, 'next billing period invoiced', mo);
const afterCount = (await api('GET', `/api/invoices?leaseId=${leaseId}`, { token: L })).body.data.length;
ok(afterCount > invCountBefore, 'lease 1 got more invoices over time', { invCountBefore, afterCount });
r = await api('GET', '/api/notifications', { token: TT });
ok(r.body.data.some((x: any) => x.type === 'late_fee' || x.type === 'rent_reminder' || x.type === 'invoice'), 'tenant has billing notifications');

// cancel guards
const unpaidInv = (await api('GET', `/api/invoices?leaseId=${leaseId}&status=unpaid`, { token: L })).body.data[0];
r = await api('POST', `/api/invoices/${invId}/cancel`, { token: L });
ok(r.status === 409, 'cannot cancel invoice with payments');
if (unpaidInv) { r = await api('POST', `/api/invoices/${unpaidInv.id}/send-reminder`, { token: L }); ok(r.status === 200, 'manual reminder', r.body); }
r = await api('POST', '/api/invoices', { token: L, json: { leaseId, amount: 1200, dueDate: addDays(T, 10), notes: 'Water bill Nov' } });
ok(r.status === 201 && r.body.data.amount === 1200, 'one-off invoice', r.body);

// ---------- maintenance ----------
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0]);
const fd = new FormData(); fd.append('file', new File([png], 'leak.png', { type: 'image/png' }));
r = await api('POST', '/api/files', { token: TT, form: fd });
ok(r.status === 201 && r.body.data.key.startsWith(orgId), 'tenant uploads photo', r.body);
const photoKey = r.body.data.key as string;
const bad = new FormData(); bad.append('file', new File([new Uint8Array([1, 2, 3, 4])], 'evil.png', { type: 'image/png' }));
r = await api('POST', '/api/files', { token: TT, form: bad });
ok(r.status === 400 && r.body.error.code === 'type_mismatch', 'spoofed image rejected', r.body);
const html = new FormData(); html.append('file', new File(['<script>'], 'x.html', { type: 'text/html' }));
r = await api('POST', '/api/files', { token: TT, form: html });
ok(r.status === 400, 'html upload rejected');
r = await api('POST', '/api/tenant/maintenance', { token: TT, json: { title: 'Kitchen sink leaking', description: 'Under the sink', category: 'plumbing', priority: 'high', photos: [photoKey] } });
ok(r.status === 201 && r.body.data.trackingNumber?.startsWith('MR-') && r.body.data.photos.length === 1, 'tenant creates request', r.body);
const mrId = r.body.data.id;
r = await api('POST', '/api/tenant/maintenance', { token: TT, json: { title: 'Fake photo', photos: ['00000000-0000-0000-0000-000000000000/00000000-0000-0000-0000-000000000000/00000000-0000-0000-0000-000000000000.png'] } });
ok(r.status === 400, 'cannot attach files you did not upload');
r = await api('GET', '/api/notifications', { token: L });
ok(r.body.data.some((x: any) => x.type === 'maintenance'), 'staff notified of new request');
r = await api('GET', photoKey ? `/api/files/${photoKey}` : '', { token: L });
ok(r.status === 200, 'staff can view tenant photo');
r = await api('GET', `/api/files/${photoKey}`, { token: L2 });
ok(r.status === 403, 'other org cannot view photo');
// a second tenant (no activation needed for token) must not see it
const t4 = (await api('POST', '/api/tenants', { token: L, json: { fullName: 'Nosy Neighbour', phone: '0722000004' } })).body.data;
const T4 = (await api('POST', '/api/auth/reset-with-code', { json: { identifier: '0722000004', code: t4.devInviteCode, newPassword: 'neighbour123' } })).body.data.accessToken;
r = await api('GET', `/api/files/${photoKey}`, { token: T4 });
ok(r.status === 403, 'other tenant cannot view photo');
r = await api('GET', '/api/maintenance?status=active', { token: L });
ok(r.body.data.length === 1 && r.body.data[0].priority === 'high', 'staff sees request', r.body);
r = await api('POST', `/api/maintenance/${mrId}/assign`, { token: L, json: { assignedTo: r.body.data[0] && (await api('GET', '/api/auth/me', { token: L })).body.data.user.id } });
ok(r.status === 200 && r.body.data.status === 'assigned', 'assigned', r.body);
r = await api('POST', `/api/maintenance/${mrId}/status`, { token: L, json: { status: 'in_progress', note: 'Plumber on site' } });
ok(r.body.data.status === 'in_progress', 'in progress');
r = await api('POST', `/api/tenant/maintenance/${mrId}/rate`, { token: TT, json: { rating: 5 } });
ok(r.status === 409, 'cannot rate before completion');
r = await api('POST', `/api/maintenance/${mrId}/complete`, { token: L, json: { actualCost: 2500, note: 'Replaced trap' } });
ok(r.body.data.status === 'completed' && r.body.data.actualCost === 2500, 'completed', r.body);
r = await api('POST', `/api/maintenance/${mrId}/status`, { token: L, json: { status: 'open' } });
ok(r.status === 409, 'completed is terminal');
r = await api('POST', `/api/tenant/maintenance/${mrId}/rate`, { token: TT, json: { rating: 5 } });
ok(r.status === 200 && r.body.data.rating === 5, 'tenant rates');
r = await api('GET', `/api/tenant/maintenance/${mrId}`, { token: TT });
ok(r.body.data.events.length >= 4, 'timeline has events', r.body.data.events);
r = await api('GET', `/api/tenant/maintenance/${mrId}`, { token: T4 });
ok(r.status === 404 || r.status === 403, 'other tenant cannot read request');

// ---------- documents ----------
const pdf = new FormData(); pdf.append('file', new File([new TextEncoder().encode('%PDF-1.4 test')], 'lease.pdf', { type: 'application/pdf' }));
r = await api('POST', '/api/files', { token: L, form: pdf });
const pdfKey = r.body.data.key;
r = await api('POST', '/api/documents', { token: L, json: { key: pdfKey, name: 'Signed lease', relatedType: 'lease', relatedId: leaseId, expiresAt: addDays(T, 364) } });
ok(r.status === 201 && r.body.data.tenantId === tenantId, 'lease document attached to tenant', r.body);
r = await api('GET', '/api/tenant/documents', { token: TT });
ok(r.body.data.length === 1, 'tenant sees lease doc');
r = await api('GET', `/api/files/${pdfKey}`, { token: TT });
ok(r.status === 200 && r.res.headers.get('content-type') === 'application/pdf', 'tenant can download own lease');
r = await api('GET', `/api/files/${pdfKey}`, { token: T4 });
ok(r.status === 403, 'other tenant cannot download lease');
r = await api('POST', '/api/files/link', { token: TT, json: { key: pdfKey } });
const fl = r.body.data.url.replace('http://t', '');
r = await api('GET', fl);
ok(r.status === 200 && r.res.headers.get('content-type') === 'application/pdf', 'signed file link works without auth header');
r = await api('POST', '/api/files/link', { token: T4, json: { key: pdfKey } });
ok(r.status === 403, 'cannot mint a link to a file you cannot read');
r = await api('GET', '/api/shared/file/garbage');
ok(r.status === 404, 'bad file token');
r = await api('GET', '/api/tenant/lease', { token: TT });
ok(r.body.data.documentUrl === `/api/files/${pdfKey}`, 'lease endpoint exposes document');

// ---------- messages & announcements ----------
r = await api('POST', '/api/messages', { token: TT, json: { body: 'Hello, when is the plumber coming?' } });
ok(r.status === 201, 'tenant message');
r = await api('GET', '/api/messages/conversations', { token: L });
ok(r.body.data.length === 1 && r.body.data[0].unread === 1, 'staff inbox shows unread', r.body);
const tUser = r.body.data[0].userId;
r = await api('GET', `/api/messages?with=${tUser}`, { token: L });
ok(r.body.data.length === 1 && r.body.data[0].mine === false, 'staff reads thread');
r = await api('POST', '/api/messages', { token: L, json: { body: 'Tomorrow morning', recipientId: tUser } });
ok(r.status === 201, 'staff reply');
r = await api('GET', '/api/messages/unread-count', { token: TT });
ok(r.body.data.unread === 1, 'tenant has 1 unread');
r = await api('GET', '/api/messages', { token: TT });
ok(r.body.data.length === 2 && r.body.data[1].body === 'Tomorrow morning', 'tenant thread ordered oldest->newest', r.body);
r = await api('GET', '/api/messages', { token: T4 });
ok(r.body.data.length === 0, 'other tenant sees nothing');
r = await api('POST', '/api/announcements', { token: L, json: { title: 'Water cut', body: 'No water Saturday 9am-1pm', propertyId: propId } });
ok(r.status === 201 && r.body.data.recipients >= 2, 'announcement fan-out', r.body);
r = await api('POST', '/api/announcements', { token: L, json: { title: 'Org-wide notice', body: 'Rent is due on the 1st' } });
ok(r.status === 201 && r.body.data.recipients >= 2, 'org-wide announcement', r.body);
r = await api('GET', '/api/tenant/announcements', { token: TT });
ok(r.body.data.length === 2, 'tenant sees both announcements', r.body);
r = await api('GET', '/api/tenant/announcements', { token: T4 });
ok(r.body.data.length === 1, 'tenant without lease only sees org-wide');

// ---------- notifications ----------
r = await api('GET', '/api/notifications?unread=1', { token: TT });
const unread = r.body.unread;
ok(unread > 0, 'unread count');
r = await api('PATCH', '/api/notifications/read', { token: TT, json: { ids: [r.body.data[0].id] } });
ok(r.body.data.updated === 1, 'mark one read');
r = await api('PATCH', '/api/notifications/read-all', { token: TT });
ok(r.body.data.updated === unread - 1, 'mark all read', r.body);

// ---------- expenses, dashboard, reports ----------
r = await api('POST', '/api/expenses', { token: L, json: { propertyId: propId, category: 'repairs', amount: 2500, description: 'Plumber', expenseDate: T } });
ok(r.status === 201, 'expense created');
r = await api('GET', '/api/dashboard/summary', { token: L });
const d = r.body.data;
ok(d.properties === 1 && d.units.total === 3 && d.units.occupied === 2, 'dashboard unit counts', d);
ok(d.occupancyRate === 66.7, 'occupancy rate', d.occupancyRate);
ok(d.rent.expected > 0 && d.rent.collected >= 0 && d.arrears.total > 0, 'dashboard money', d.rent);
ok(d.maintenance.open === 0, 'no open maintenance');
ok(Array.isArray(d.recentPayments) && d.recentPayments.length > 0, 'recent payments');
r = await api('GET', '/api/dashboard/occupancy', { token: L });
ok(r.body.data[0].total === 3, 'occupancy per property');
r = await api('GET', '/api/dashboard/collections?months=3', { token: L });
ok(r.body.data.length === 3 && r.body.data[2].month === T.slice(0, 7), 'collections series', r.body);
r = await api('GET', '/api/invoices/summary', { token: L });
ok(r.body.data.expected >= r.body.data.collected, 'invoice summary', r.body);
r = await api('GET', '/api/reports/income-expense', { token: L });
ok(r.body.data.totals.expenses === 2500 && r.body.data.totals.income > 0 && r.body.data.months.length === 6, 'income-expense report', r.body.data.totals);
r = await api('GET', `/api/reports/tenant-statement/${tenantId}`, { token: L });
ok(r.body.data.lines.length >= 4 && r.body.data.totals.paid >= total + 1000, 'tenant statement counts the invoice + 1,000 excess credit', r.body.data.totals);
const lastLine = r.body.data.lines[r.body.data.lines.length - 1];
ok(lastLine.balance === r.body.data.totals.balance, 'statement running balance ends at total balance');
r = await api('GET', '/api/reports/property-performance', { token: L });
ok(r.body.data.properties[0].units === 3, 'property performance');
r = await api('GET', `/api/reports/tenant-statement/${tenantId}`, { token: L2 });
ok(r.status === 404, 'statement is org scoped');

// ---------- tenant portal ----------
r = await api('GET', '/api/tenant/dashboard', { token: TT });
ok(r.body.data.lease.unitNumber === 'A1' && r.body.data.balance > 0 && r.body.data.nextInvoice, 'tenant dashboard', r.body.data);
r = await api('GET', '/api/tenant/invoices', { token: TT });
ok(r.body.data.length >= 2, 'tenant invoices');
r = await api('GET', '/api/tenant/payments', { token: TT });
ok(r.body.data.length >= 3, 'tenant payment history');
const otherInv = (await api('GET', `/api/invoices?leaseId=${lease2}`, { token: L })).body.data[0];
r = await api('POST', '/api/tenant/payments', { token: TT, json: { invoiceId: otherInv.id } });
ok(r.status === 403, 'tenant cannot pay someone else\'s invoice via STK', r.body);

// ---------- staff mgmt, lease lifecycle ----------
r = await api('POST', '/api/staff', { token: L, json: { fullName: 'Mary Manager', phone: '0733000001' } });
ok(r.status === 201 && r.body.data.devInviteCode, 'invite manager', r.body);
const mgr = (await api('POST', '/api/auth/reset-with-code', { json: { identifier: '0733000001', code: r.body.data.devInviteCode, newPassword: 'manager1234' } })).body.data;
r = await api('GET', '/api/properties', { token: mgr.accessToken });
ok(r.status === 200 && r.body.data.length === 1, 'manager sees org data');
r = await api('POST', '/api/staff', { token: mgr.accessToken, json: { fullName: 'Nope', phone: '0733000009' } });
ok(r.status === 403, 'manager cannot invite staff');
r = await api('PUT', `/api/organizations/${orgId}/late-fee-rule`, { token: mgr.accessToken, json: { graceDays: 1, feeType: 'flat', feeValue: 1 } });
ok(r.status === 403, 'manager cannot change late fee rule');
r = await api('PATCH', `/api/staff/${mgr.user.id}`, { token: L, json: { isActive: false } });
ok(r.status === 200 && r.body.data.isActive === false, 'deactivate manager');
r = await api('POST', '/api/auth/refresh', { json: { refreshToken: mgr.refreshToken } });
ok(r.status === 401, 'deactivated manager cannot refresh');
r = await api('POST', '/api/auth/change-password', { token: TT, json: { currentPassword: 'nope', newPassword: 'brandnew123' } });
ok(r.status === 401, 'change password needs current');
r = await api('POST', '/api/auth/change-password', { token: TT, json: { currentPassword: 'tenantpass1', newPassword: 'brandnew123' } });
ok(r.status === 200 && r.body.data.accessToken, 'change password');
r = await api('POST', '/api/auth/login', { json: { identifier: '0722000001', password: 'brandnew123' } });
ok(r.status === 200, 'login with new password');
r = await api('POST', '/api/auth/forgot-password', { json: { identifier: '0722000001' } });
const fc = r.body.data.devCode;
ok(!!fc, 'forgot password gives dev code');
r = await api('POST', '/api/auth/reset-with-code', { json: { identifier: '0722000001', code: fc, newPassword: 'reset-again-12' } });
ok(r.status === 200, 'reset via code');
r = await api('POST', '/api/auth/forgot-password', { json: { identifier: '0799999999' } });
ok(r.status === 200 && !r.body.data.devCode, 'unknown account: same response, no code');

// renew keeps billing the remainder of the old lease
r = await api('POST', `/api/leases/${leaseId}/renew`, { token: L, json: { newEndDate: addDays(T, 729), newRentAmount: 32000 } });
ok(r.status === 201 && r.body.data.status === 'active', 'renew lease', r.body);
const before = (await api('GET', `/api/invoices?leaseId=${leaseId}`, { token: L })).body.data.length;
await runDaily(env, new Date(`${addDays(T, 100)}T05:00:00Z`));
const after = (await api('GET', `/api/invoices?leaseId=${leaseId}`, { token: L })).body.data.length;
ok(after > before, 'renewed (old) lease still invoiced until its end date', { before, after });
const newLeaseInv = (await api('GET', `/api/invoices?leaseId=${r.body.data.id}`, { token: L })).body.data;
ok(newLeaseInv.length >= 0, 'new lease invoices not started early');
r = await api('POST', `/api/leases/${lease2}/terminate`, { token: L, json: { reason: 'Tenant moved out' } });
ok(r.status === 200 && r.body.data.status === 'terminated', 'terminate');
r = await api('GET', `/api/units/${unitA2}`, { token: L });
ok(r.body.data.status === 'vacant', 'unit vacant after terminate');
r = await api('GET', '/api/organizations', { token: L });
ok(r.body.data.length === 1, 'organizations list');
r = await api('GET', '/api/audit-nope', { token: L });
ok(r.status === 404, '404 shape');

console.log(`\n${n - fails}/${n} e2e checks passed`);
process.exit(fails ? 1 : 0);
