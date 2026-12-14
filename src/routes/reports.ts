import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../types';
import { validate } from '../lib/validate';
import { notFound } from '../lib/errors';
import { addMonthsYm, isoDate, today } from '../lib/dates';
import { fullStaffGuard, orgOf } from '../lib/ctx';
import { toKes } from '../lib/money';

const r = new Hono<AppEnv>();
r.use('*', fullStaffGuard);

const range = z.object({ from: isoDate.optional(), to: isoDate.optional(), propertyId: z.string().optional() });
const resolveRange = (q: { from?: string; to?: string }) => {
  const t = today();
  return { from: q.from ?? `${addMonthsYm(t.slice(0, 7), -5)}-01`, to: q.to ?? t };
};

// GET /api/reports/income-expense?from=&to=&propertyId=
r.get('/income-expense', validate('query', range), async (c) => {
  const q = c.req.valid('query');
  const { from, to } = resolveRange(q);
  const db = c.env.DB;
  const prop = q.propertyId ?? null;
  const [income, expenses, cats] = await db.batch([
    db.prepare(
      `SELECT substr(pay.paid_at,1,7) AS m, SUM(pay.amount) AS total FROM payments pay
       JOIN leases l ON l.id = pay.lease_id JOIN units u ON u.id = l.unit_id
       WHERE pay.organization_id = ? AND pay.kind = 'rent' AND substr(pay.paid_at,1,10) BETWEEN ? AND ? AND (? IS NULL OR u.property_id = ?) GROUP BY m`,
    ).bind(orgOf(c), from, to, prop, prop),
    db.prepare(
      `SELECT substr(expense_date,1,7) AS m, SUM(amount) AS total FROM expenses
       WHERE organization_id = ? AND expense_date BETWEEN ? AND ? AND (? IS NULL OR property_id = ?) GROUP BY m`,
    ).bind(orgOf(c), from, to, prop, prop),
    db.prepare(
      `SELECT COALESCE(category,'other') AS category, SUM(amount) AS total FROM expenses
       WHERE organization_id = ? AND expense_date BETWEEN ? AND ? AND (? IS NULL OR property_id = ?) GROUP BY category ORDER BY total DESC`,
    ).bind(orgOf(c), from, to, prop, prop),
  ]);
  const inc = new Map((income!.results as any[]).map((x) => [x.m, x.total as number]));
  const exp = new Map((expenses!.results as any[]).map((x) => [x.m, x.total as number]));
  const months: Array<{ month: string; income: number; expenses: number; net: number }> = [];
  for (let m = from.slice(0, 7); m <= to.slice(0, 7); m = addMonthsYm(m, 1)) {
    const i = inc.get(m) ?? 0;
    const e = exp.get(m) ?? 0;
    months.push({ month: m, income: toKes(i), expenses: toKes(e), net: toKes(i - e) });
  }
  const totalIncome = [...inc.values()].reduce((a, b) => a + b, 0);
  const totalExpenses = [...exp.values()].reduce((a, b) => a + b, 0);
  return c.json({
    data: {
      from, to, propertyId: prop,
      totals: { income: toKes(totalIncome), expenses: toKes(totalExpenses), net: toKes(totalIncome - totalExpenses) },
      months,
      expensesByCategory: (cats!.results as any[]).map((x) => ({ category: x.category, amount: toKes(x.total) })),
    },
  });
});

// GET /api/reports/tenant-statement/:tenantId?from=&to= — invoices, payments and a running balance
r.get('/tenant-statement/:tenantId', validate('query', z.object({ from: isoDate.optional(), to: isoDate.optional() })), async (c) => {
  const q = c.req.valid('query');
  const tenant = await c.env.DB.prepare(
    `SELECT t.id, u.full_name, u.phone, u.email FROM tenants t LEFT JOIN users u ON u.id = t.user_id WHERE t.id = ? AND t.organization_id = ?`,
  ).bind(c.req.param('tenantId'), orgOf(c)).first<any>();
  if (!tenant) throw notFound('Tenant not found');
  const from = q.from ?? '0000-01-01';
  const to = q.to ?? '9999-12-31';
  const [inv, pay] = await c.env.DB.batch([
    c.env.DB.prepare(
      `SELECT i.invoice_number, i.due_date AS date, i.total_amount AS amount, i.notes, i.period_start FROM invoices i JOIN leases l ON l.id = i.lease_id
       WHERE l.tenant_id = ? AND i.organization_id = ? AND i.status NOT IN ('cancelled','draft') AND i.due_date BETWEEN ? AND ?`,
    ).bind(tenant.id, orgOf(c), from, to),
    c.env.DB.prepare(
      `SELECT pay.receipt_number, substr(pay.paid_at,1,10) AS date, pay.amount, pay.payment_method, pay.transaction_ref FROM payments pay JOIN leases l ON l.id = pay.lease_id
       WHERE l.tenant_id = ? AND pay.organization_id = ? AND pay.kind NOT IN ('deposit','refunded') AND substr(pay.paid_at,1,10) BETWEEN ? AND ?`,
    ).bind(tenant.id, orgOf(c), from, to),
  ]);
  type Line = { date: string; type: 'invoice' | 'payment'; reference: string; description: string; debit: number; credit: number };
  const lines: Line[] = [
    ...(inv!.results as any[]).map((i): Line => ({ date: i.date, type: 'invoice', reference: i.invoice_number, description: i.notes ?? (i.period_start ? `Rent from ${i.period_start}` : 'Charge'), debit: i.amount, credit: 0 })),
    ...(pay!.results as any[]).map((p): Line => ({ date: p.date, type: 'payment', reference: p.receipt_number, description: `Payment (${String(p.payment_method).replace('_', ' ')})${p.transaction_ref ? ` ${p.transaction_ref}` : ''}`, debit: 0, credit: p.amount })),
  ].sort((a, b) => (a.date === b.date ? (a.type === b.type ? 0 : a.type === 'invoice' ? -1 : 1) : a.date < b.date ? -1 : 1));
  let balance = 0;
  const rows = lines.map((l) => { balance += l.debit - l.credit; return { ...l, debit: toKes(l.debit), credit: toKes(l.credit), balance: toKes(balance) }; });
  return c.json({
    data: {
      tenant: { id: tenant.id, name: tenant.full_name, phone: tenant.phone, email: tenant.email }, from: q.from ?? null, to: q.to ?? null,
      totals: { charged: toKes(lines.reduce((a, l) => a + l.debit, 0)), paid: toKes(lines.reduce((a, l) => a + l.credit, 0)), balance: toKes(balance) },
      lines: rows,
    },
  });
});

// GET /api/reports/property-performance?from=&to=
r.get('/property-performance', validate('query', range), async (c) => {
  const { from, to } = resolveRange(c.req.valid('query'));
  const org = orgOf(c);
  const { results } = await c.env.DB.prepare(
    `SELECT p.id, p.name,
       (SELECT COUNT(*) FROM units u WHERE u.property_id = p.id) AS units,
       (SELECT COUNT(*) FROM units u WHERE u.property_id = p.id AND u.status = 'occupied') AS occupied,
       (SELECT COALESCE(SUM(i.total_amount),0) FROM invoices i JOIN leases l ON l.id = i.lease_id JOIN units u ON u.id = l.unit_id
          WHERE u.property_id = p.id AND i.status NOT IN ('cancelled','draft') AND i.due_date BETWEEN ?2 AND ?3) AS billed,
       (SELECT COALESCE(SUM(pay.amount),0) FROM payments pay JOIN leases l ON l.id = pay.lease_id JOIN units u ON u.id = l.unit_id
          WHERE u.property_id = p.id AND pay.kind = 'rent' AND substr(pay.paid_at,1,10) BETWEEN ?2 AND ?3) AS collected,
       (SELECT COALESCE(SUM(e.amount),0) FROM expenses e WHERE e.property_id = p.id AND e.expense_date BETWEEN ?2 AND ?3) AS expenses
     FROM properties p WHERE p.organization_id = ?1 AND p.is_active = 1 ORDER BY p.name`,
  ).bind(org, from, to).all<any>();
  return c.json({
    data: {
      from, to,
      properties: results.map((p) => ({
        propertyId: p.id, name: p.name, units: p.units, occupied: p.occupied,
        occupancyRate: p.units ? Math.round((p.occupied / p.units) * 1000) / 10 : 0,
        billed: toKes(p.billed), collected: toKes(p.collected), expenses: toKes(p.expenses), net: toKes(p.collected - p.expenses),
      })),
    },
  });
});

export default r;
