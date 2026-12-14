import type { Env } from '../types';
import { toKes } from './money';
import { signJwt, verifyJwt } from './crypto';

export type ReceiptData = {
  receiptNumber: string; paidAt: string; amount: number; method: string; reference: string | null; kind: string;
  invoiceNumber: string | null; description: string; periodStart: string | null; periodEnd: string | null; balanceAfter: number | null;
  tenantName: string | null; unit: string | null; property: string | null; organization: string; organizationPhone: string | null;
};

const LABEL: Record<string, string> = { water: 'Water bill', garbage: 'Garbage collection', utility_deposit: 'Electricity & water deposit (refundable)', charge: 'Charge', rent: 'Rent' };
const describe = (r: any): string => {
  if (r.kind === 'deposit') return 'Security deposit (refundable)';
  const base = LABEL[r.invoice_kind ?? ''] ?? 'Rent';
  return r.invoice_number ? `${base}, invoice ${r.invoice_number}` : base;
};

export async function loadReceipt(env: Env, paymentId: string, orgId: string, tenantUserId?: string): Promise<ReceiptData | null> {
  const r = await env.DB.prepare(
    `SELECT pay.*, o.name AS org_name, o.phone AS org_phone, i.invoice_number, i.kind AS invoice_kind, i.notes AS invoice_notes, i.period_start, i.period_end, i.total_amount, i.amount_paid,
            tu.full_name AS tenant_name, un.unit_number, p.name AS property_name, t.user_id AS tenant_user
     FROM payments pay
     JOIN organizations o ON o.id = pay.organization_id
     JOIN leases l ON l.id = pay.lease_id
     JOIN tenants t ON t.id = l.tenant_id
     LEFT JOIN users tu ON tu.id = t.user_id
     JOIN units un ON un.id = l.unit_id JOIN properties p ON p.id = un.property_id
     LEFT JOIN invoices i ON i.id = pay.invoice_id
     WHERE pay.id = ? AND pay.organization_id = ?`,
  ).bind(paymentId, orgId).first<any>();
  if (!r) return null;
  if (tenantUserId && r.tenant_user !== tenantUserId) return null; // tenants only see their own receipts
  return {
    receiptNumber: r.receipt_number, paidAt: r.paid_at, amount: toKes(r.amount), method: r.payment_method, reference: r.transaction_ref,
    kind: r.kind, description: describe(r), invoiceNumber: r.invoice_number ?? null, periodStart: r.period_start ?? null, periodEnd: r.period_end ?? null,
    balanceAfter: r.total_amount != null ? toKes(Math.max(0, r.total_amount - r.amount_paid)) : null,
    tenantName: r.tenant_name, unit: r.unit_number, property: r.property_name, organization: r.org_name, organizationPhone: r.org_phone,
  };
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const fmt = (n: number) => n.toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function renderReceiptHtml(r: ReceiptData): string {
  const row = (k: string, v: unknown) => (v == null || v === '' ? '' : `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Receipt ${esc(r.receiptNumber)}</title>
<style>body{font-family:system-ui,sans-serif;background:#f4f5f7;margin:0;padding:24px;color:#1b1f23}
.card{max-width:480px;margin:auto;background:#fff;border-radius:12px;padding:28px;box-shadow:0 2px 10px #0001}
h1{font-size:18px;margin:0 0 4px}.muted{color:#6b7280;font-size:13px}.amt{font-size:32px;font-weight:700;margin:18px 0}
table{width:100%;border-collapse:collapse}td{padding:8px 0;border-top:1px solid #eee;font-size:14px;vertical-align:top}td:first-child{color:#6b7280;width:42%}
.paid{display:inline-block;background:#e6f6ec;color:#17803d;border-radius:99px;padding:2px 10px;font-size:12px;font-weight:600}
@media print{body{background:#fff;padding:0}.card{box-shadow:none}}</style></head><body><div class="card">
<h1>${esc(r.organization)}</h1><div class="muted">${esc(r.organizationPhone ?? '')}</div>
<div class="amt">KES ${fmt(r.amount)} <span class="paid">PAID</span></div>
<table>${row('Receipt no.', r.receiptNumber)}${row('Date', new Date(r.paidAt).toLocaleString('en-KE', { timeZone: 'Africa/Nairobi' }))}
${row('Received from', r.tenantName)}${row('Property', r.property && r.unit ? `${r.property} · ${r.unit}` : r.property)}
${row('For', r.description)}
${row('Period', r.periodStart ? `${r.periodStart} to ${r.periodEnd}` : null)}${row('Method', r.method.replace('_', ' '))}${row('Reference', r.reference)}
${row('Balance on invoice', r.balanceAfter != null ? `KES ${fmt(r.balanceAfter)}` : null)}</table>
<p class="muted" style="margin-top:20px">Computer generated receipt. Use your browser's Print &rarr; Save as PDF to keep a copy.</p></div></body></html>`;
}

const RECEIPT_TTL = 15 * 60;
export const signReceiptToken = (env: Env, paymentId: string, orgId: string) =>
  signJwt({ pur: 'receipt', sub: paymentId, org: orgId }, env.JWT_SECRET, RECEIPT_TTL);

export async function readReceiptToken(env: Env, token: string): Promise<{ paymentId: string; orgId: string } | null> {
  const c = await verifyJwt<{ pur?: string; sub: string; org: string }>(token, env.JWT_SECRET);
  return c && c.pur === 'receipt' ? { paymentId: c.sub, orgId: c.org } : null;
}
