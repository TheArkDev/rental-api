import type { Env } from '../types';
import { conflict, notFound, unprocessable } from './errors';
import { isUnique, isUniqueOn } from './sql';
import { newReceiptNumber } from './billing';
import { notifyUser } from './notify';
import { money } from './invoicing';
import { today } from './dates';
import { applyCredits, kindEffect, paymentKindFor } from './credits';

export type ApplyPaymentInput = {
  orgId: string;
  invoiceId: string;
  amount: number;            // cents
  method: 'mpesa' | 'bank_transfer' | 'card' | 'cash' | 'other';
  ref?: string | null;
  paidAt?: string;           // ISO timestamp
  recordedBy?: string | null;
  notes?: string | null;
  /** strict (staff entry): reject overpayment. lenient (M-Pesa): money already moved, so park any excess as unallocated. */
  strict: boolean;
};

export type ApplyPaymentResult = { paymentIds: string[]; receiptNumbers: string[]; allocated: number; unallocated: number };

const PAY_COLS = `id, organization_id, invoice_id, lease_id, amount, payment_method, transaction_ref, receipt_number, paid_at, recorded_by, notes, kind`;

/**
 * Records a payment against an invoice atomically. The INSERT and the invoice UPDATE share one guard
 * (open invoice, and amount_paid + amount <= total) inside a single D1 batch, so concurrent payments can
 * never overpay an invoice or leave the ledger and the invoice out of step.
 */
export async function applyPayment(env: Env, p: ApplyPaymentInput): Promise<ApplyPaymentResult> {
  const inv = await env.DB.prepare(
    `SELECT i.id, i.kind, i.lease_id, i.status, i.total_amount, i.amount_paid, i.due_date, i.invoice_number, t.user_id AS tenant_user
     FROM invoices i JOIN leases l ON l.id = i.lease_id JOIN tenants t ON t.id = l.tenant_id
     WHERE i.id = ? AND i.organization_id = ?`,
  ).bind(p.invoiceId, p.orgId).first<any>();
  if (!inv) throw notFound('Invoice not found');
  if (inv.status === 'cancelled' || inv.status === 'draft') throw conflict('This invoice is not payable', 'invoice_closed');

  const outstanding = Math.max(0, inv.total_amount - inv.amount_paid);
  if (p.strict) {
    if (outstanding === 0) throw conflict('This invoice is already fully paid', 'already_paid');
    if (p.amount > outstanding) {
      throw unprocessable(`Amount exceeds the outstanding balance of ${money(outstanding)}`, 'overpayment');
    }
  }
  const allocated = Math.min(p.amount, outstanding);
  const unallocated = p.amount - allocated;
  const nowIso = new Date().toISOString();
  const paidAt = p.paidAt ?? nowIso;
  const receiptNo = newReceiptNumber(today());
  const ids: string[] = [];
  const receipts: string[] = [];
  const stmts: D1PreparedStatement[] = [];

  if (allocated > 0) {
    const id = crypto.randomUUID();
    ids.push(id); receipts.push(receiptNo);
    const guard = `EXISTS (SELECT 1 FROM invoices WHERE id = ? AND organization_id = ? AND status IN ('pending','partial','overdue') AND amount_paid + ? <= total_amount)`;
    stmts.push(
      env.DB.prepare(`INSERT INTO payments (${PAY_COLS}) SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE ${guard}`)
        .bind(id, p.orgId, p.invoiceId, inv.lease_id, allocated, p.method, p.ref ?? null, receiptNo, paidAt, p.recordedBy ?? null, p.notes ?? null,
          paymentKindFor(inv.kind), p.invoiceId, p.orgId, allocated),
      env.DB.prepare(
        `UPDATE invoices SET amount_paid = amount_paid + ?,
           status = CASE WHEN amount_paid + ? >= total_amount THEN 'paid' WHEN due_date < ? THEN 'overdue'
                         WHEN amount_paid + ? > 0 THEN 'partial' ELSE 'pending' END,
           updated_at = ?
         WHERE id = ? AND organization_id = ? AND status IN ('pending','partial','overdue') AND amount_paid + ? <= total_amount`,
      ).bind(allocated, allocated, today(), allocated, nowIso, p.invoiceId, p.orgId, allocated),
    );
    const extra = kindEffect(env, inv.kind, inv.lease_id, ids[0]!, allocated);
    if (extra) stmts.push(extra);
  }
  if (unallocated > 0) {
    const id = crypto.randomUUID();
    const rn = newReceiptNumber(today());
    ids.push(id); receipts.push(rn);
    stmts.push(
      env.DB.prepare(`INSERT INTO payments (${PAY_COLS}) VALUES (?,?,NULL,?,?,?,NULL,?,?,?,?,'rent')`)
        .bind(id, p.orgId, inv.lease_id, unallocated, p.method, rn, paidAt, p.recordedBy ?? null,
          `Unallocated excess${p.ref ? ` of ${p.ref}` : ''} (invoice ${inv.invoice_number} was already settled)`),
    );
  }

  try {
    const res = await env.DB.batch(stmts);
    if (allocated > 0 && res[0]!.meta.changes !== 1) {
      throw conflict('The invoice changed while recording this payment. Please retry.', 'invoice_changed');
    }
  } catch (e) {
    if (isUniqueOn(e, 'transaction_ref')) throw conflict('This transaction reference was already recorded', 'duplicate_reference');
    throw e;
  }

  // an overpayment that was parked as credit goes straight onto whatever else the tenant owes
  if (unallocated > 0) await applyCredits(env, inv.lease_id).catch((e) => console.error('applyCredits failed', e));

  if (inv.tenant_user && p.method !== 'mpesa') {
    await notifyUser(env, {
      userId: inv.tenant_user, type: 'payment', title: 'Payment received',
      body: `${money(p.amount)} for ${inv.invoice_number}. Receipt ${receipts[0]}`, data: { paymentId: ids[0] }, sms: true,
    });
  } else if (inv.tenant_user) {
    await notifyUser(env, {
      userId: inv.tenant_user, type: 'payment', title: 'M-Pesa payment received',
      body: `${money(p.amount)} for ${inv.invoice_number}. Receipt ${receipts[0]}`, data: { paymentId: ids[0] },
    });
  }
  return { paymentIds: ids, receiptNumbers: receipts, allocated, unallocated };
}

/** Deposit received outside of invoices (security deposit). */
export async function recordDeposit(env: Env, o: { orgId: string; leaseId: string; amount: number; method: ApplyPaymentInput['method']; ref?: string | null; recordedBy: string; notes?: string | null }) {
  const lease = await env.DB.prepare('SELECT id, deposit_amount, deposit_paid, status FROM leases WHERE id = ? AND organization_id = ?')
    .bind(o.leaseId, o.orgId).first<any>();
  if (!lease) throw notFound('Lease not found');
  if (lease.status === 'draft' || lease.status === 'terminated') throw conflict('Deposits can only be recorded on active leases', 'lease_not_active');
  if (lease.deposit_paid + o.amount > lease.deposit_amount) {
    throw unprocessable(`Deposit would exceed the agreed ${money(lease.deposit_amount)}`, 'overpayment');
  }
  const id = crypto.randomUUID();
  const receipt = newReceiptNumber(today());
  const nowIso = new Date().toISOString();
  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO payments (${PAY_COLS}) VALUES (?,?,NULL,?,?,?,?,?,?,?,?,'deposit')`,
      ).bind(id, o.orgId, o.leaseId, o.amount, o.method, o.ref ?? null, receipt, nowIso, o.recordedBy, o.notes ?? 'Security deposit'),
      env.DB.prepare('UPDATE leases SET deposit_paid = deposit_paid + ?, updated_at = ? WHERE id = ? AND deposit_paid + ? <= deposit_amount')
        .bind(o.amount, nowIso, o.leaseId, o.amount),
    ]);
  } catch (e) {
    if (isUnique(e)) throw conflict('This transaction reference was already recorded', 'duplicate_reference');
    throw e;
  }
  return { paymentId: id, receiptNumber: receipt };
}

/**
 * Applies an unallocated payment (money received after an invoice was already settled) to another invoice of the
 * same lease. All-or-nothing: the payment amount must fit within the invoice's outstanding balance.
 */
export async function allocatePayment(env: Env, o: { orgId: string; paymentId: string; invoiceId: string }) {
  const pay = await env.DB.prepare(`SELECT id, lease_id, amount, invoice_id, kind FROM payments WHERE id = ? AND organization_id = ?`).bind(o.paymentId, o.orgId).first<any>();
  if (!pay) throw notFound('Payment not found');
  if (pay.invoice_id || pay.kind !== 'rent') throw conflict('This payment is already allocated', 'already_allocated');
  const inv = await env.DB.prepare(`SELECT id, lease_id, status, total_amount, amount_paid FROM invoices WHERE id = ? AND organization_id = ?`).bind(o.invoiceId, o.orgId).first<any>();
  if (!inv) throw notFound('Invoice not found');
  if (inv.lease_id !== pay.lease_id) throw conflict('The invoice belongs to a different lease', 'lease_mismatch');
  const outstanding = inv.total_amount - inv.amount_paid;
  if (!['pending', 'partial', 'overdue'].includes(inv.status) || outstanding <= 0) throw conflict('This invoice is not payable', 'invoice_closed');
  if (pay.amount > outstanding) throw unprocessable(`The payment (${money(pay.amount)}) is larger than the invoice balance (${money(outstanding)})`, 'overpayment');
  const guard = `EXISTS (SELECT 1 FROM invoices WHERE id = ? AND organization_id = ? AND status IN ('pending','partial','overdue') AND amount_paid + ? <= total_amount)`;
  const res = await env.DB.batch([
    env.DB.prepare(`UPDATE payments SET invoice_id = ? WHERE id = ? AND invoice_id IS NULL AND kind = 'rent' AND ${guard}`)
      .bind(o.invoiceId, o.paymentId, o.invoiceId, o.orgId, pay.amount),
    env.DB.prepare(
      `UPDATE invoices SET amount_paid = amount_paid + ?,
         status = CASE WHEN amount_paid + ? >= total_amount THEN 'paid' WHEN due_date < ? THEN 'overdue' WHEN amount_paid + ? > 0 THEN 'partial' ELSE 'pending' END,
         updated_at = ?
       WHERE id = ? AND organization_id = ? AND status IN ('pending','partial','overdue') AND amount_paid + ? <= total_amount
         AND EXISTS (SELECT 1 FROM payments WHERE id = ? AND invoice_id = ?)`,
    ).bind(pay.amount, pay.amount, today(), pay.amount, new Date().toISOString(), o.invoiceId, o.orgId, pay.amount, o.paymentId, o.invoiceId),
  ]);
  if (res[0]!.meta.changes !== 1 || res[1]!.meta.changes !== 1) throw conflict('The invoice changed. Please retry.', 'invoice_changed');
}
