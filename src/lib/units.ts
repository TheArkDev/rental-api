import { z } from 'zod';
import { kes, toKes } from './money';

export const unitInput = z.object({
  unitNumber: z.string().trim().min(1).max(50),
  floor: z.string().max(20).optional(),
  bedrooms: z.number().min(0).max(50).default(0),
  bathrooms: z.number().min(0).max(50).default(0),
  sizeSqm: z.number().min(0).max(100000).optional(),
  rentAmount: kes,
  depositAmount: kes.default(0),
  amenities: z.array(z.string().max(50)).max(30).default([]),
  notes: z.string().max(2000).optional(),
  waterMeterNo: z.string().trim().max(50).nullable().optional(),
  electricityMeterNo: z.string().trim().max(50).nullable().optional(),   // prepaid (token) meter number
});
export type UnitInput = z.output<typeof unitInput>;

export const unitDto = (u: any) => ({
  id: u.id,
  propertyId: u.property_id,
  propertyName: u.property_name,
  unitNumber: u.unit_number,
  floor: u.floor,
  bedrooms: u.bedrooms,
  bathrooms: u.bathrooms,
  sizeSqm: u.size_sqm,
  rentAmount: toKes(u.rent_amount),
  depositAmount: toKes(u.deposit_amount),
  status: u.status,
  amenities: JSON.parse(u.amenities ?? '[]'),
  notes: u.notes,
  waterMeterNo: u.water_meter_no ?? null,
  electricityMeterNo: u.electricity_meter_no ?? null,
  createdAt: u.created_at,
});

/** Returns an un-run prepared statement so callers can batch it (property onboarding) or run it alone. */
export const insertUnit = (db: D1Database, propertyId: string, u: UnitInput) =>
  db
    .prepare(
      `INSERT INTO units (id, property_id, unit_number, floor, bedrooms, bathrooms, size_sqm, rent_amount, deposit_amount, amenities, notes, water_meter_no, electricity_meter_no)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .bind(
      crypto.randomUUID(), propertyId, u.unitNumber, u.floor ?? null, u.bedrooms, u.bathrooms,
      u.sizeSqm ?? null, u.rentAmount, u.depositAmount, JSON.stringify(u.amenities), u.notes ?? null,
      u.waterMeterNo || null, u.electricityMeterNo || null,
    );

/** Unit joined with its property name, only if the property belongs to `orgId`. */
export const getUnitInOrg = (db: D1Database, id: string, orgId: string) =>
  db
    .prepare(
      `SELECT u.*, p.name AS property_name FROM units u JOIN properties p ON p.id = u.property_id
       WHERE u.id = ? AND p.organization_id = ?`,
    )
    .bind(id, orgId)
    .first<any>();
