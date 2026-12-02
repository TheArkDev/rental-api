import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../types';
import { validate } from '../lib/validate';
import { addDays, addMonthsYm, isoMonth, today } from '../lib/dates';
import { staffGuard, orgOf } from '../lib/ctx';
import { toKes } from '../lib/money';
import { OPEN_STATUSES } from './maintenance';
import { paymentDto } from './invoices';

const r = new Hono<AppEnv>();
r.use('*', staffGuard);

const pct = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : 0);

// GET /api/dashboard/summary?month=YYYY-MM
r.get('/summary', validate('query', z.object({ month: isoMonth.optional() })), async (c) => {
  const org = orgOf(c);
  const t = today();
  const month = c.req.valid('query').month ?? t.slice(0, 7);
  const db = c.env.DB;
  const [props, units, monthInv, open, received, maint, expiring, expiringList, recent] = await db.batch([
    db.prepare('SELECT COUNT(*) AS n FROM properties WHERE organization_id = ? AND is_active = 1').bind(org),
    db.prepare(`SELECT u.status, COUNT(*) AS n FROM units u JOIN properties p ON p.id = u.property_id WHERE p.organization_id = ? AND p.is_active = 1 GROUP BY u.status`).bind(org),
    db.prepare(
      `SELECT COALESCE(SUM(total_amount),0) AS expected, COALESCE(SUM(MIN(amount_paid,total_amount)),0) AS collected
       FROM invoices WHERE organization_id = ? AND status NOT IN ('cancelled','draft') AND substr(due_date,1,7) = ?`,
    ).bind(org, month),
    db.prepare(
      `SELECT COALESCE(SUM(total_amount - amount_paid),0) AS outstanding, COUNT(*) AS n,
              COALESCE(SUM(CASE WHEN due_date < ?1 THEN total_amount - amount_paid ELSE 0 END),0) AS overdue_amount,
              COALESCE(SUM(CASE WHEN due_date < ?1 THEN 1 ELSE 0 END),0) AS overdue_count
       FROM invoices WHERE organization_id = ?2 AND status IN ('pending','partial','overdue') AND amount_paid < total_amount`,
    ).bind(t, org),
    db.prepare(`SELECT COALESCE(SUM(amount),0) AS n FROM payments WHERE organization_id = ? AND kind = 'rent' AND substr(paid_at,1,7) = ?`).bind(org, month),
    db.prepare(`SELECT COUNT(*) AS open, COALESCE(SUM(priority = 'emergency'),0) AS emergency FROM maintenance_requests WHERE organization_id = ? AND status IN ${OPEN_STATUSES}`).bind(org),
    db.prepare(`SELECT COUNT(*) AS n FROM leases WHERE organization_id = ? AND status = 'active' AND end_date BETWEEN ? AND ?`).bind(org, t, addDays(t, 60)),
    db.prepare(
      `SELECT l.id, l.end_date, un.unit_number, p.name AS property_name, tu.full_name AS tenant_name
       FROM leases l JOIN units un ON un.id = l.unit_id JOIN properties p ON p.id = un.property_id
       JOIN tenants tn ON tn.id = l.tenant_id LEFT JOIN users tu ON tu.id = tn.user_id
       WHERE l.organization_id = ? AND l.status = 'active' AND l.end_date BETWEEN ? AND ? ORDER BY l.end_date LIMIT 5`,
    ).bind(org, t, addDays(t, 60)),
    db.prepare(
      `SELECT pay.*, tu.full_name AS tenant_name, un.unit_number, p.name AS property_name, i.invoice_number
       FROM payments pay JOIN leases l ON l.id = pay.lease_id JOIN tenants tn ON tn.id = l.tenant_id LEFT JOIN users tu ON tu.id = tn.user_id
       JOIN units un ON un.id = l.unit_id JOIN properties p ON p.id = un.property_id LEFT JOIN invoices i ON i.id = pay.invoice_id
       WHERE pay.organization_id = ? ORDER BY pay.paid_at DESC LIMIT 5`,
    ).bind(org),
  ]);

  const byStatus: Record<string, number> = { vacant: 0, occupied: 0, maintenance: 0, reserved: 0 };
  for (const u of units!.results as any[]) byStatus[u.status] = u.n;
  const totalUnits = Object.values(byStatus).reduce((a, b) => a + b, 0);
  const mi = monthInv!.results[0] as any;
  const oi = open!.results[0] as any;
  const mt = maint!.results[0] as any;

  return c.json({
    data: {
      month,
      properties: (props!.results[0] as any).n,
      units: { total: totalUnits, ...byStatus },
      occupancyRate: pct(byStatus.occupied!, totalUnits),
      rent: {
        expected: toKes(mi.expected), collected: toKes(mi.collected), outstanding: toKes(Math.max(0, mi.expected - mi.collected)),
        collectionRate: pct(mi.collected, mi.expected), receivedThisMonth: toKes((received!.results[0] as any).n),
      },
      arrears: { total: toKes(oi.outstanding), invoices: oi.n, overdueAmount: toKes(oi.overdue_amount), overdueInvoices: oi.overdue_count },
      maintenance: { open: mt.open, emergency: mt.emergency },
      expiringLeases: {
        count: (expiring!.results[0] as any).n,
        items: (expiringList!.results as any[]).map((l) => ({ leaseId: l.id, tenantName: l.tenant_name, unit: `${l.property_name} · ${l.unit_number}`, endDate: l.end_date })),
      },
      recentPayments: (recent!.results as any[]).map(paymentDto),
    },
  });
});

// GET /api/dashboard/occupancy — per property
r.get('/occupancy', async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT p.id, p.name, COUNT(u.id) AS total, COALESCE(SUM(u.status = 'occupied'),0) AS occupied, COALESCE(SUM(u.status = 'vacant'),0) AS vacant
     FROM properties p LEFT JOIN units u ON u.property_id = p.id WHERE p.organization_id = ? AND p.is_active = 1 GROUP BY p.id ORDER BY p.name`,
  ).bind(orgOf(c)).all<any>();
  return c.json({ data: results.map((p) => ({ propertyId: p.id, name: p.name, total: p.total, occupied: p.occupied, vacant: p.vacant, occupancyRate: pct(p.occupied, p.total) })) });
});

// GET /api/dashboard/collections?months=6 — expected vs collected, oldest first
r.get('/collections', validate('query', z.object({ months: z.coerce.number().int().min(1).max(24).default(6) })), async (c) => {
  const n = c.req.valid('query').months;
  const thisMonth = today().slice(0, 7);
  const first = addMonthsYm(thisMonth, -(n - 1));
  const { results } = await c.env.DB.prepare(
    `SELECT substr(due_date,1,7) AS m, SUM(total_amount) AS expected, SUM(MIN(amount_paid,total_amount)) AS collected
     FROM invoices WHERE organization_id = ? AND status NOT IN ('cancelled','draft') AND substr(due_date,1,7) >= ? AND substr(due_date,1,7) <= ?
     GROUP BY m`,
  ).bind(orgOf(c), first, thisMonth).all<any>();
  const byMonth = new Map(results.map((x) => [x.m as string, x]));
  const data = Array.from({ length: n }, (_, i) => {
    const m = addMonthsYm(first, i);
    const row = byMonth.get(m);
    const expected = row?.expected ?? 0;
    const collected = row?.collected ?? 0;
    return { month: m, expected: toKes(expected), collected: toKes(collected), rate: pct(collected, expected) };
  });
  return c.json({ data });
});

export default r;
