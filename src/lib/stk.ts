// Shared by the staff and tenant routes: start an STK push for an invoice and report on its progress.
import type { Env } from '../types';
import { badRequest, conflict, forbidden, notFound, tooMany } from './errors';
import { stkPush, stkQuery, handleStkCallback, mockCompleteIfDue, mpesaMode } from './mpesa';
import { normalizeKePhone } from './phone';
import { money } from './invoicing';
import { toKes } from './money';

export async function initiateStk(
  env: Env,
  o: { orgId: string; invoiceId: string; userId: string; phone: string; amountCents?: number; tenantUserId?: string },
) {
  const phone = normalizeKePhone(o.phone);
  if (!phone) throw badRequest('Enter a valid Safaricom number (e.g. 0712345678)', 'invalid_phone');

  const inv = await env.DB.prepare(
    `SELECT i.id, i.kind, i.invoice_number, i.status, i.total_amount, i.amount_paid, t.user_id AS tenant_user,
            (SELECT g.payment_method || ': ' || COALESCE(g.payment_details, '') FROM garbage_services g JOIN units un ON un.property_id = g.property_id WHERE un.id = l.unit_id AND g.billing_mode = 'direct' AND g.is_active = 1) AS direct_garbage
     FROM invoices i JOIN leases l ON l.id = i.lease_id JOIN tenants t ON t.id = l.tenant_id
     WHERE i.id = ? AND i.organization_id = ?`,
  ).bind(o.invoiceId, o.orgId).first<any>();
  if (!inv) throw notFound('Invoice not found');
  if (o.tenantUserId && inv.tenant_user !== o.tenantUserId) throw forbidden('This invoice does not belong to you');
  if (!['pending', 'partial', 'overdue'].includes(inv.status)) throw conflict('This invoice is not payable', 'invoice_closed');

  if (inv.kind === 'garbage' && inv.direct_garbage) throw conflict(`Garbage is paid directly to the collector (${inv.direct_garbage}). Your landlord records it and a receipt is generated.`, 'pay_collector');
  const outstanding = inv.total_amount - inv.amount_paid;
  if (outstanding <= 0) throw conflict('This invoice is already fully paid', 'already_paid');

  // whole shillings only; rounding the default up means a KES 1,500.50 invoice can still be cleared (excess is parked, not lost)
  const amountKes = o.amountCents != null ? Math.round(o.amountCents / 100) : Math.ceil(outstanding / 100);
  if (amountKes < 1) throw badRequest('Minimum M-Pesa amount is KES 1', 'invalid_amount');
  if (amountKes * 100 > outstanding + 99) throw badRequest(`Amount exceeds the balance of ${money(outstanding)}`, 'overpayment');

  const recent = await env.DB.prepare(
    `SELECT 1 FROM mpesa_transactions WHERE invoice_id = ? AND status = 'initiated' AND created_at > ? LIMIT 1`,
  ).bind(o.invoiceId, new Date(Date.now() - 60_000).toISOString()).first();
  if (recent) throw tooMany('A payment prompt was just sent. Check your phone or wait a minute before retrying.', 'stk_pending');

  const res = await stkPush(env, { phone, amountKes, reference: inv.invoice_number, description: inv.kind === 'rent' ? 'Rent' : 'Payment' });
  await env.DB.prepare(
    `INSERT INTO mpesa_transactions (id, organization_id, invoice_id, user_id, phone, amount, merchant_request_id, checkout_request_id)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).bind(crypto.randomUUID(), o.orgId, o.invoiceId, o.userId, phone, amountKes * 100, res.merchantRequestId, res.checkoutRequestId).run();

  return { checkoutRequestId: res.checkoutRequestId, status: 'initiated' as const, amount: amountKes, message: res.customerMessage, mock: mpesaMode(env) === 'mock' };
}

export type StkStatus = { checkoutRequestId: string; status: string; amount: number; receipt: string | null; message: string | null };

export async function stkStatus(env: Env, checkoutId: string, scope: { orgId: string; userId?: string }): Promise<StkStatus> {
  let tx = await env.DB.prepare('SELECT * FROM mpesa_transactions WHERE checkout_request_id = ? AND organization_id = ?')
    .bind(checkoutId, scope.orgId).first<any>();
  if (!tx || (scope.userId && tx.user_id !== scope.userId)) throw notFound('Payment request not found');

  if (tx.status === 'initiated') {
    await mockCompleteIfDue(env, tx);
    const age = Date.now() - Date.parse(tx.created_at);
    if (age > 20_000) {
      const q = await stkQuery(env, checkoutId);
      if (q && q.resultCode !== 0) {
        await handleStkCallback(env, { checkoutRequestId: checkoutId, merchantRequestId: tx.merchant_request_id ?? '', resultCode: q.resultCode, resultDesc: q.resultDesc });
      } else if (age > 10 * 60_000) {
        await env.DB.prepare(`UPDATE mpesa_transactions SET status = 'timeout', result_desc = 'No response from M-Pesa', updated_at = ? WHERE id = ? AND status = 'initiated'`)
          .bind(new Date().toISOString(), tx.id).run();
      }
    }
    tx = await env.DB.prepare('SELECT * FROM mpesa_transactions WHERE id = ?').bind(tx.id).first<any>();
  }
  return { checkoutRequestId: checkoutId, status: tx.status, amount: toKes(tx.amount), receipt: tx.mpesa_receipt ?? null, message: tx.result_desc ?? null };
}
