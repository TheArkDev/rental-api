import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../types';
import { validate } from '../lib/validate';
import { notFound } from '../lib/errors';
import { audit } from '../lib/audit';
import { isoDate, isoMonth } from '../lib/dates';
import { fullStaffGuard, orgOf } from '../lib/ctx';
import { kesPositive, toKes } from '../lib/money';
import { assertOwnUploads, fileUrl } from '../lib/storage';

export const EXPENSE_CATEGORIES = ['repairs', 'utilities', 'management_fees', 'taxes', 'insurance', 'cleaning', 'security', 'other'] as const;

const dto = (e: any) => ({
  id: e.id, propertyId: e.property_id, propertyName: e.property_name ?? null, category: e.category, amount: toKes(e.amount),
  description: e.description, expenseDate: e.expense_date, receiptUrl: e.receipt_key ? fileUrl(e.receipt_key) : null, createdAt: e.created_at,
});
const SELECT = `SELECT e.*, p.name AS property_name FROM expenses e LEFT JOIN properties p ON p.id = e.property_id`;

const r = new Hono<AppEnv>();
r.use('*', fullStaffGuard);

r.get(
  '/',
  validate('query', z.object({
    month: isoMonth.optional(), propertyId: z.string().optional(), category: z.enum(EXPENSE_CATEGORIES).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(100), offset: z.coerce.number().int().min(0).default(0),
  })),
  async (c) => {
    const q = c.req.valid('query');
    const where = ['e.organization_id = ?'];
    const params: unknown[] = [orgOf(c)];
    if (q.month) { where.push('substr(e.expense_date,1,7) = ?'); params.push(q.month); }
    if (q.propertyId) { where.push('e.property_id = ?'); params.push(q.propertyId); }
    if (q.category) { where.push('e.category = ?'); params.push(q.category); }
    const { results } = await c.env.DB.prepare(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY e.expense_date DESC, e.created_at DESC LIMIT ? OFFSET ?`)
      .bind(...params, q.limit, q.offset).all();
    return c.json({ data: results.map(dto) });
  },
);

r.post(
  '/',
  validate('json', z.object({
    propertyId: z.string().optional(), category: z.enum(EXPENSE_CATEGORIES), amount: kesPositive,
    description: z.string().trim().max(500).optional(), expenseDate: isoDate, receiptKey: z.string().optional(),
  })),
  async (c) => {
    const b = c.req.valid('json');
    if (b.propertyId && !(await c.env.DB.prepare('SELECT 1 FROM properties WHERE id = ? AND organization_id = ?').bind(b.propertyId, orgOf(c)).first())) throw notFound('Property not found');
    if (b.receiptKey) await assertOwnUploads(c.env, c.get('user'), [b.receiptKey]);
    const id = crypto.randomUUID();
    await c.env.DB.prepare('INSERT INTO expenses (id, organization_id, property_id, category, amount, description, expense_date, receipt_key, created_by) VALUES (?,?,?,?,?,?,?,?,?)')
      .bind(id, orgOf(c), b.propertyId ?? null, b.category, b.amount, b.description ?? null, b.expenseDate, b.receiptKey ?? null, c.get('user').id).run();
    await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'expense.create', entityType: 'expense', entityId: id });
    return c.json({ data: dto(await c.env.DB.prepare(`${SELECT} WHERE e.id = ?`).bind(id).first()) }, 201);
  },
);

r.delete('/:id', async (c) => {
  const res = await c.env.DB.prepare('DELETE FROM expenses WHERE id = ? AND organization_id = ?').bind(c.req.param('id'), orgOf(c)).run();
  if (!res.meta.changes) throw notFound('Expense not found');
  await audit(c, { orgId: orgOf(c), userId: c.get('user').id, action: 'expense.delete', entityType: 'expense', entityId: c.req.param('id') });
  return c.json({ data: { ok: true } });
});

export default r;
