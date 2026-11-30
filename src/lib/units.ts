import { z } from 'zod';
import { kes, toKes } from './money';

export const unitInput = z.object({
  unitNumber: z.string().min(1).max(50),
  floor: z.string().max(20).optional(),
  bedrooms: z.number().min(0).max(20).default(0),
  bathrooms: z.number().min(0).max(20).default(0),
  sizeSqm: z.number().positive().optional(),
  rentAmount: kes,
  depositAmount: kes.default(0),
  amenities: z.array(z.string().max(50)).max(30).default([]),
  notes: z.string().max(1000).optional(),
});
export type UnitInput = z.infer<typeof unitInput>;

export function insertUnit(db: D1Database, propertyId: string, u: UnitInput) {
  return db
    .prepare(
      `INSERT INTO units (id, property_id, unit_number, floor, bedrooms, bathrooms, size_sqm, rent_amount, deposit_amount, amenities, notes)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .bind(crypto.randomUUID(), propertyId, u.unitNumber, u.floor ?? null, u.bedrooms, u.bathrooms,
      u.sizeSqm ?? null, u.rentAmount, u.depositAmount, JSON.stringify(u.amenities), u.notes ?? null);
}

export const unitDto = (r: any) => ({
  id: r.id,
  propertyId: r.property_id,
  propertyName: r.property_name,
  unitNumber: r.unit_number,
  floor: r.floor,
  bedrooms: r.bedrooms,
  bathrooms: r.bathrooms,
  sizeSqm: r.size_sqm,
  rentAmount: toKes(r.rent_amount),
  depositAmount: toKes(r.deposit_amount),
  status: r.status,
  amenities: JSON.parse(r.amenities ?? '[]'),
  notes: r.notes,
  createdAt: r.created_at,
});

/** Fetches a unit only if it belongs to the caller's organization. */
export const getUnitInOrg = (db: D1Database, id: string, orgId: string) =>
  db.prepare(
    `SELECT u.*, p.name AS property_name FROM units u JOIN properties p ON p.id = u.property_id
     WHERE u.id = ? AND p.organization_id = ?`,
  ).bind(id, orgId).first<any>();
