// Safaricom Daraja: STK push (Lipa na M-Pesa Online). 'mock' mode lets the whole flow run locally with no network.
import type { Env } from '../types';
import { badRequest, upstream } from './errors';
import { applyPayment } from './payments';
import { timingSafeEqual } from './crypto';

export const mpesaMode = (env: Env): 'mock' | 'sandbox' | 'production' => {
  const m = env.MPESA_ENV ?? 'mock';
  if (m === 'production') return 'production';
  if (m === 'sandbox') return 'sandbox';
  // never allow the fake gateway to run against real money
  return env.ENVIRONMENT === 'production' ? 'sandbox' : 'mock';
};

const base = (env: Env) => (mpesaMode(env) === 'production' ? 'https://api.safaricom.co.ke' : 'https://sandbox.safaricom.co.ke');

let tokenCache: { token: string; exp: number; key: string } | null = null;

async function accessToken(env: Env): Promise<string> {
  const key = `${env.MPESA_CONSUMER_KEY}:${env.MPESA_ENV}`;
  if (tokenCache && tokenCache.key === key && tokenCache.exp > Date.now() + 30_000) return tokenCache.token;
  if (!env.MPESA_CONSUMER_KEY || !env.MPESA_CONSUMER_SECRET) throw upstream('M-Pesa is not configured', 'mpesa_not_configured');
  const res = await fetch(`${base(env)}/oauth/v1/generate?grant_type=client_credentials`, {
    headers: { Authorization: `Basic ${btoa(`${env.MPESA_CONSUMER_KEY}:${env.MPESA_CONSUMER_SECRET}`)}` },
  });
  if (!res.ok) throw upstream('Could not authenticate with M-Pesa');
  const j = (await res.json()) as { access_token: string; expires_in: string };
  tokenCache = { token: j.access_token, exp: Date.now() + Number(j.expires_in) * 1000, key };
  return j.access_token;
}

const stamp = (d = new Date()) => d.toISOString().replace(/[-:T]/g, '').slice(0, 14); // yyyyMMddHHmmss
const password = (env: Env, ts: string) => btoa(`${env.MPESA_SHORTCODE}${env.MPESA_PASSKEY}${ts}`);

export type StkResult = { merchantRequestId: string; checkoutRequestId: string; customerMessage: string };

export async function stkPush(env: Env, o: { phone: string; amountKes: number; reference: string; description: string }): Promise<StkResult> {
  if (!Number.isInteger(o.amountKes) || o.amountKes < 1) throw badRequest('M-Pesa amounts must be whole shillings (minimum 1)', 'invalid_amount');
  if (mpesaMode(env) === 'mock') {
    return {
      merchantRequestId: `mock-m-${crypto.randomUUID().slice(0, 8)}`,
      checkoutRequestId: `ws_CO_mock_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
      customerMessage: 'MOCK: payment will be confirmed automatically in a few seconds',
    };
  }
  if (!env.MPESA_SHORTCODE || !env.MPESA_PASSKEY || !env.PUBLIC_URL || !env.MPESA_CALLBACK_SECRET) {
    throw upstream('M-Pesa is not configured', 'mpesa_not_configured');
  }
  const ts = stamp();
  const res = await fetch(`${base(env)}/mpesa/stkpush/v1/processrequest`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await accessToken(env)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      BusinessShortCode: env.MPESA_SHORTCODE,
      Password: password(env, ts),
      Timestamp: ts,
      TransactionType: env.MPESA_TRANSACTION_TYPE ?? 'CustomerPayBillOnline',
      Amount: o.amountKes,
      PartyA: o.phone,
      PartyB: env.MPESA_SHORTCODE,
      PhoneNumber: o.phone,
      CallBackURL: `${env.PUBLIC_URL.replace(/\/$/, '')}/api/mpesa/callback/${env.MPESA_CALLBACK_SECRET}`,
      AccountReference: o.reference.slice(0, 12),
      TransactionDesc: o.description.slice(0, 13),
    }),
  });
  const j = (await res.json().catch(() => ({}))) as any;
  if (!res.ok || String(j.ResponseCode) !== '0') {
    console.error('stk push rejected', res.status, JSON.stringify(j));
    throw upstream(j.errorMessage || j.ResponseDescription || 'M-Pesa rejected the request');
  }
  return { merchantRequestId: j.MerchantRequestID, checkoutRequestId: j.CheckoutRequestID, customerMessage: j.CustomerMessage ?? 'Check your phone' };
}

/** Asks Daraja what happened to a push. Only used to detect failures when the callback never arrived. */
export async function stkQuery(env: Env, checkoutRequestId: string): Promise<{ resultCode: number; resultDesc: string } | null> {
  if (mpesaMode(env) === 'mock' || !env.MPESA_SHORTCODE || !env.MPESA_PASSKEY) return null;
  try {
    const ts = stamp();
    const res = await fetch(`${base(env)}/mpesa/stkpushquery/v1/query`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${await accessToken(env)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ BusinessShortCode: env.MPESA_SHORTCODE, Password: password(env, ts), Timestamp: ts, CheckoutRequestID: checkoutRequestId }),
    });
    const j = (await res.json()) as any;
    if (j.ResultCode === undefined) return null; // "still processing" comes back as an error body
    return { resultCode: Number(j.ResultCode), resultDesc: String(j.ResultDesc ?? '') };
  } catch {
    return null;
  }
}

export type StkCallback = {
  checkoutRequestId: string;
  merchantRequestId: string;
  resultCode: number;
  resultDesc: string;
  amount?: number;
  receipt?: string;
  phone?: string;
  transactionDate?: string;
};

/** Parses Daraja's callback body. Returns null when the shape is not recognised. */
export function parseStkCallback(body: any): StkCallback | null {
  const cb = body?.Body?.stkCallback;
  if (!cb || typeof cb.CheckoutRequestID !== 'string') return null;
  const items: Array<{ Name: string; Value?: unknown }> = cb.CallbackMetadata?.Item ?? [];
  const get = (n: string) => items.find((i) => i.Name === n)?.Value;
  const date = String(get('TransactionDate') ?? '');
  return {
    checkoutRequestId: cb.CheckoutRequestID,
    merchantRequestId: String(cb.MerchantRequestID ?? ''),
    resultCode: Number(cb.ResultCode),
    resultDesc: String(cb.ResultDesc ?? ''),
    amount: get('Amount') != null ? Number(get('Amount')) : undefined,
    receipt: get('MpesaReceiptNumber') != null ? String(get('MpesaReceiptNumber')) : undefined,
    phone: get('PhoneNumber') != null ? String(get('PhoneNumber')) : undefined,
    transactionDate: /^\d{14}$/.test(date) ? `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${date.slice(8, 10)}:${date.slice(10, 12)}:${date.slice(12, 14)}+03:00` : undefined,
  };
}

export const callbackSecretOk = (env: Env, given: string) =>
  !!env.MPESA_CALLBACK_SECRET && env.MPESA_CALLBACK_SECRET.length >= 16 && timingSafeEqual(given, env.MPESA_CALLBACK_SECRET);

const STATUS_BY_CODE: Record<number, 'cancelled' | 'timeout' | 'failed'> = { 1032: 'cancelled', 1037: 'timeout' };

/** Applies a (real or mock) callback to our transaction row. Idempotent: safe to call repeatedly. */
export async function handleStkCallback(env: Env, cb: StkCallback): Promise<'applied' | 'ignored' | 'failed'> {
  const tx = await env.DB.prepare('SELECT * FROM mpesa_transactions WHERE checkout_request_id = ?').bind(cb.checkoutRequestId).first<any>();
  if (!tx || tx.status === 'success') return 'ignored';
  const now = new Date().toISOString();

  if (cb.resultCode !== 0) {
    await env.DB.prepare(
      `UPDATE mpesa_transactions SET status = ?, result_code = ?, result_desc = ?, raw_callback = ?, updated_at = ?
       WHERE id = ? AND status = 'initiated'`,
    ).bind(STATUS_BY_CODE[cb.resultCode] ?? 'failed', cb.resultCode, cb.resultDesc, JSON.stringify(cb), now, tx.id).run();
    return 'failed';
  }
  if (!cb.receipt) return 'ignored';

  // Safaricom amounts are whole KES; our rows are cents. Trust what was actually paid.
  const received = Math.round((cb.amount ?? tx.amount / 100) * 100);
  if (received !== tx.amount) console.warn(`mpesa amount mismatch for ${cb.checkoutRequestId}: asked ${tx.amount}, got ${received}`);

  if (!tx.invoice_id) return 'ignored';
  try {
    await applyPayment(env, {
      orgId: tx.organization_id, invoiceId: tx.invoice_id, amount: received, method: 'mpesa', ref: cb.receipt,
      paidAt: cb.transactionDate ? new Date(cb.transactionDate).toISOString() : now, recordedBy: tx.user_id,
      notes: `M-Pesa STK push from ${cb.phone ?? tx.phone}`, strict: false,
    });
  } catch (e: any) {
    if (e?.code !== 'duplicate_reference') throw e; // same receipt delivered twice: already recorded
  }
  await env.DB.prepare(
    `UPDATE mpesa_transactions SET status = 'success', mpesa_receipt = ?, result_code = 0, result_desc = ?, raw_callback = ?, updated_at = ? WHERE id = ?`,
  ).bind(cb.receipt, cb.resultDesc, JSON.stringify(cb), now, tx.id).run();
  return 'applied';
}

/** Mock gateway: pretend the customer approved the prompt a few seconds after it was sent. */
export async function mockCompleteIfDue(env: Env, tx: any): Promise<void> {
  if (mpesaMode(env) !== 'mock' || tx.status !== 'initiated') return;
  if (Date.now() - Date.parse(tx.created_at) < 4000) return;
  await handleStkCallback(env, {
    checkoutRequestId: tx.checkout_request_id, merchantRequestId: tx.merchant_request_id ?? '', resultCode: 0,
    resultDesc: 'The service request is processed successfully.', amount: Math.round(tx.amount / 100),
    receipt: `MOCK${crypto.randomUUID().replace(/-/g, '').slice(0, 7).toUpperCase()}`, phone: tx.phone,
  }).catch((e) => console.error('mock mpesa completion failed', e));
}
