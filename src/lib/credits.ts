// Overpayments ("unapplied payments") are applied to whatever the tenant owes, automatically.
import type { Env } from '../types';
import { newReceiptNumber } from './billing';
import { notifyUser } from './notify';
import { today } from './dates';
import { toKes } from './money';

const fmt = (cents: number) => `KES ${toKes(cents).toLocaleString('en-KE', { maximumFractionDigits: 2 })}`;
const OPEN_GUARD = `EXISTS (SELECT 1 FROM invoices WHERE id = ? AND status IN ('pending','partial','overdue') AND amount_paid + ? <= total_amount)`;

/** payments.kind for money paid against an invoice of this kind ('rent' stays 'rent'; reports only count rent). */
export const paymentKindFor = (invoiceKind: string): string => invoiceKind || 'rent';

/** Extra bookkeeping when money lands on a special invoice. Runs in the same batch, after the payment row exists. */
export function kindEffect(env: Env, invoiceKind: string, leaseId: string, paymentId: string, cents: number): D1PreparedStatement | null {
  if (invoiceKind !== 'utility_deposit') return null;
  return env.DB.prepare(
    `UPDATE leases SET utility_deposit_paid = utility_deposit_paid + ?, updated_at = ?
     WHERE id = ? AND EXISTS (SELECT 1 FROM payments WHERE id = ?)`,
  ).bind(cents, new Date().toISOString(), leaseId, paymentId);
}

/** Sum of overpayments not yet applied to any invoice of the lease. */
export async function creditBalance(env: Env, leaseId: string): Promise<number> {
  const r = await env.DB.prepare(`SELECT COALESCE(SUM(amount),0) AS n FROM payments WHERE lease_id = ? AND invoice_id IS NULL AND kind = 'rent'`).bind(leaseId).first<{ n: number }>();
  return r?.n ?? 0;
}

/**
 * Applies the lease's unapplied payments to its open invoices, oldest due date first, splitting a payment when it is
 * larger than the invoice. Safe to call any time (after a payment, when an invoice is created, from the daily job):
 * every step is one guarded D1 batch, so it can never over-pay an invoice or apply the same money twice.
 */
export async function applyCredits(env: Env, leaseId: string): Promise<{ applied: number; invoices: string[] }> {
  let applied = 0;
  const touched: string[] = [];
  for (let step = 0; step < 25; step++) {
    const credit = await env.DB.prepare(
      `SELECT id, organization_id, amount, payment_method, receipt_number FROM payments
       WHERE lease_id = ? AND invoice_id IS NULL AND kind = 'rent' ORDER BY paid_at, created_at, id LIMIT 1`,
    ).bind(leaseId).first<any>();
    if (!credit) break;
    const inv = await env.DB.prepare(
      `SELECT id, kind, total_amount, amount_paid, invoice_number FROM invoices
       WHERE lease_id = ? AND status IN ('pending','partial','overdue') AND amount_paid < total_amount
       ORDER BY due_date, created_at, id LIMIT 1`,
    ).bind(leaseId).first<any>();
    if (!inv) break;

    const take = Math.min(credit.amount, inv.total_amount - inv.amount_paid);
    const now = new Date().toISOString();
    const note = `Applied automatically from earlier overpayment (receipt ${credit.receipt_number ?? '-'})`;
    const kind = paymentKindFor(inv.kind);
    const updInvoice = (payId: string) =>
      env.DB.prepare(
        `UPDATE invoices SET amount_paid = amount_paid + ?,
           status = CASE WHEN amount_paid + ? >= total_amount THEN 'paid' WHEN due_date < ? THEN 'overdue' WHEN amount_paid + ? > 0 THEN 'partial' ELSE 'pending' END,
           updated_at = ?
         WHERE id = ? AND status IN ('pending','partial','overdue') AND amount_paid + ? <= total_amount
           AND EXISTS (SELECT 1 FROM payments WHERE id = ? AND invoice_id = ?)`,
      ).bind(take, take, today(), take, now, inv.id, take, payId, inv.id);

    let stmts: D1PreparedStatement[];
    let payId: string;
    if (take === credit.amount) {
      payId = credit.id; // the whole payment fits: just attach it
      stmts = [
        env.DB.prepare(`UPDATE payments SET invoice_id = ?, kind = ?, notes = COALESCE(notes || ' | ', '') || ? WHERE id = ? AND invoice_id IS NULL AND amount = ? AND ${OPEN_GUARD}`)
          .bind(inv.id, kind, note, credit.id, credit.amount, inv.id, take),
        updInvoice(payId),
      ];
    } else {
      payId = crypto.randomUUID(); // the payment is bigger than the bill: carve the needed part off into its own row
      stmts = [
        env.DB.prepare(`UPDATE payments SET amount = amount - ? WHERE id = ? AND invoice_id IS NULL AND amount = ? AND ${OPEN_GUARD}`)
          .bind(take, credit.id, credit.amount, inv.id, take),
        env.DB.prepare(
          `INSERT INTO payments (id, organization_id, invoice_id, lease_id, amount, payment_method, transaction_ref, receipt_number, paid_at, recorded_by, notes, kind)
           SELECT ?,?,?,?,?,?,NULL,?,?,NULL,?,? WHERE EXISTS (SELECT 1 FROM payments WHERE id = ? AND amount = ?) AND ${OPEN_GUARD}`,
        ).bind(payId, credit.organization_id, inv.id, leaseId, take, credit.payment_method, newReceiptNumber(today()), now, note, kind,
          credit.id, credit.amount - take, inv.id, take),
        updInvoice(payId),
      ];
    }
    const extra = kindEffect(env, inv.kind, leaseId, payId, take);
    if (extra) stmts.push(extra);
    const res = await env.DB.batch(stmts);
    if (res[0]!.meta.changes !== 1 && take === credit.amount) break;       // concurrent change: stop, the next run retries
    if (take !== credit.amount && (res[0]!.meta.changes !== 1 || res[2]!.meta.changes !== 1)) break;
    if (take === credit.amount && res[1]!.meta.changes !== 1) break;
    applied += take;
    touched.push(inv.invoice_number);
  }
  if (applied > 0) {
    const t = await env.DB.prepare('SELECT t.user_id FROM leases l JOIN tenants t ON t.id = l.tenant_id WHERE l.id = ?').bind(leaseId).first<{ user_id: string | null }>();
    if (t?.user_id) {
      await notifyUser(env, {
        userId: t.user_id, type: 'payment', title: 'Overpayment applied',
        body: `${fmt(applied)} from your earlier overpayment was applied to ${[...new Set(touched)].join(', ')}`, data: { leaseId },
      });
    }
  }
  return { applied, invoices: [...new Set(touched)] };
}

/** Daily safety net: every lease that still holds unapplied money gets another try. */
export async function sweepCredits(env: Env): Promise<number> {
  const { results } = await env.DB.prepare(`SELECT DISTINCT lease_id FROM payments WHERE invoice_id IS NULL AND kind = 'rent'`).all<{ lease_id: string }>();
  let total = 0;
  for (const r of results) total += (await applyCredits(env, r.lease_id)).applied;
  return total;
}
