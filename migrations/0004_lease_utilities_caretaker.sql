-- Phase 5: caretaker role, meters + water billing, utility deposit, other charges, garbage service,
-- tenant move-in onboarding, notice to vacate, move-out clearance + deposit refunds, change requests.
-- Additive only (ALTER ... ADD COLUMN / CREATE): safe to apply on a database that already has data.

-- CARETAKER ---------------------------------------------------------------
-- The users.role CHECK cannot be widened without rebuilding `users`, and on D1 dropping that table would run the
-- ON DELETE CASCADE / SET NULL actions of every child table. So a caretaker is stored as role 'manager' with
-- access = 'view_only' and is surfaced by the API as role 'caretaker' (see src/lib/roles.ts).
ALTER TABLE users ADD COLUMN access TEXT NOT NULL DEFAULT 'full' CHECK (access IN ('full','view_only'));

-- METERS ------------------------------------------------------------------
ALTER TABLE units ADD COLUMN water_meter_no       TEXT;
ALTER TABLE units ADD COLUMN electricity_meter_no TEXT;   -- the prepaid (token) meter number the tenant buys tokens for

CREATE TABLE meter_readings (
  id               TEXT PRIMARY KEY,
  organization_id  TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  unit_id          TEXT NOT NULL REFERENCES units(id) ON DELETE CASCADE,
  lease_id         TEXT REFERENCES leases(id) ON DELETE SET NULL,
  meter_type       TEXT NOT NULL CHECK (meter_type IN ('water','electricity')),
  meter_no         TEXT,
  reading          REAL NOT NULL CHECK (reading >= 0),
  reading_date     TEXT NOT NULL,
  photo_key        TEXT,
  source           TEXT NOT NULL CHECK (source IN ('move_in','tenant','staff','move_out')),
  recorded_by      TEXT REFERENCES users(id),
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_meter_unit ON meter_readings(unit_id, meter_type, reading_date);

-- Billing rules for utilities. property_id NULL = organization default (same pattern as late_fee_rules).
CREATE TABLE utility_settings (
  id                       TEXT PRIMARY KEY,
  organization_id          TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  property_id              TEXT REFERENCES properties(id) ON DELETE CASCADE,
  water_rate               INTEGER NOT NULL DEFAULT 0,    -- cents per unit (m3)
  water_fixed_charge       INTEGER NOT NULL DEFAULT 0,    -- cents added to every water bill
  water_reading_day        INTEGER NOT NULL DEFAULT 25 CHECK (water_reading_day BETWEEN 1 AND 28),
  water_due_days           INTEGER NOT NULL DEFAULT 7,    -- days from the reading to the bill's due date
  utility_deposit_percent  INTEGER NOT NULL DEFAULT 10 CHECK (utility_deposit_percent BETWEEN 0 AND 100),
  updated_at               TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE UNIQUE INDEX uq_utility_org_default ON utility_settings(organization_id) WHERE property_id IS NULL;
CREATE UNIQUE INDEX uq_utility_property    ON utility_settings(property_id)     WHERE property_id IS NOT NULL;

CREATE TABLE water_bills (
  id                TEXT PRIMARY KEY,
  organization_id   TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  lease_id          TEXT NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
  unit_id           TEXT NOT NULL REFERENCES units(id) ON DELETE CASCADE,
  period            TEXT NOT NULL,                        -- YYYY-MM
  meter_no          TEXT,
  status            TEXT NOT NULL DEFAULT 'awaiting_reading' CHECK (status IN ('awaiting_reading','billed','baseline')),
  previous_reading  REAL,
  current_reading   REAL,
  units_used        REAL,
  rate              INTEGER,
  fixed_charge      INTEGER,
  amount            INTEGER,
  invoice_id        TEXT REFERENCES invoices(id) ON DELETE SET NULL,
  requested_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  submitted_at      TEXT,
  UNIQUE (lease_id, period)
);
CREATE INDEX idx_water_bills_org ON water_bills(organization_id, period);

-- DEPOSITS ----------------------------------------------------------------
-- Electricity & water deposit: a percentage (default 10%) of the monthly rent, paid once, refundable on clearance.
ALTER TABLE leases ADD COLUMN utility_deposit_amount INTEGER NOT NULL DEFAULT 0;
ALTER TABLE leases ADD COLUMN utility_deposit_paid   INTEGER NOT NULL DEFAULT 0;

-- NOTICE TO VACATE ----------------------------------------------------------
ALTER TABLE leases ADD COLUMN notice_date       TEXT;
ALTER TABLE leases ADD COLUMN vacate_date       TEXT;
ALTER TABLE leases ADD COLUMN notice_reason     TEXT;
ALTER TABLE leases ADD COLUMN original_end_date TEXT;

-- INVOICES: not only rent any more -------------------------------------------
ALTER TABLE invoices ADD COLUMN kind  TEXT NOT NULL DEFAULT 'rent';   -- rent | water | garbage | charge | utility_deposit
ALTER TABLE invoices ADD COLUMN items TEXT;                           -- JSON [{label, amount(cents)}] breakdown
ALTER TABLE invoices ADD COLUMN ref   TEXT;                           -- idempotency key for generated non-rent invoices
CREATE UNIQUE INDEX uq_invoices_lease_ref ON invoices(lease_id, ref) WHERE ref IS NOT NULL;

-- OTHER CHARGES ---------------------------------------------------------------
CREATE TABLE rental_charges (
  id               TEXT PRIMARY KEY,
  organization_id  TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  property_id      TEXT NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  unit_id          TEXT REFERENCES units(id) ON DELETE CASCADE,        -- NULL = every unit of the property
  name             TEXT NOT NULL,
  description      TEXT,
  amount           INTEGER NOT NULL CHECK (amount > 0),
  frequency        TEXT NOT NULL DEFAULT 'monthly' CHECK (frequency IN ('one_time','monthly')),
  is_active        INTEGER NOT NULL DEFAULT 1,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_rental_charges_property ON rental_charges(property_id);

-- What the tenant agreed to: copied from rental_charges when the lease is drafted (landlord can edit while draft).
CREATE TABLE lease_charges (
  id           TEXT PRIMARY KEY,
  lease_id     TEXT NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  description  TEXT,
  amount       INTEGER NOT NULL CHECK (amount > 0),
  frequency    TEXT NOT NULL DEFAULT 'monthly' CHECK (frequency IN ('one_time','monthly'))
);
CREATE INDEX idx_lease_charges_lease ON lease_charges(lease_id);

-- GARBAGE COLLECTION ----------------------------------------------------------
CREATE TABLE garbage_services (
  id                TEXT PRIMARY KEY,
  organization_id   TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  property_id       TEXT NOT NULL UNIQUE REFERENCES properties(id) ON DELETE CASCADE,
  provider_name     TEXT NOT NULL,
  provider_phone    TEXT,
  collection_days   TEXT NOT NULL DEFAULT '[]',          -- JSON array, e.g. ["Mon","Thu"]
  collection_time   TEXT,
  fee               INTEGER NOT NULL DEFAULT 0,          -- cents per month
  billing_mode      TEXT NOT NULL DEFAULT 'platform' CHECK (billing_mode IN ('platform','direct')),
  payment_method    TEXT NOT NULL DEFAULT 'mpesa',       -- mpesa | mpesa_paybill | mpesa_till | cash | bank | other
  payment_details   TEXT,                                -- e.g. "Paybill 123456, account = unit number"
  notes             TEXT,
  is_active         INTEGER NOT NULL DEFAULT 1,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- MOVE-IN ONBOARDING ------------------------------------------------------------
CREATE TABLE lease_onboarding (
  id                    TEXT PRIMARY KEY,
  organization_id       TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  lease_id              TEXT NOT NULL UNIQUE REFERENCES leases(id) ON DELETE CASCADE,
  tenant_id             TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  status                TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','submitted','approved','changes_requested')),
  agreed_at             TEXT,
  signed_paper_key      TEXT,
  id_keys               TEXT NOT NULL DEFAULT '[]',
  no_defects            INTEGER NOT NULL DEFAULT 0,
  condition_items       TEXT NOT NULL DEFAULT '[]',      -- JSON [{item, description, photoKeys[]}]
  water_reading         REAL,
  water_photo_key       TEXT,
  electricity_reading   REAL,
  electricity_photo_key TEXT,
  submitted_at          TEXT,
  reviewed_by           TEXT REFERENCES users(id),
  reviewed_at           TEXT,
  review_note           TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- MOVE-OUT CLEARANCE + REFUND ------------------------------------------------------
CREATE TABLE lease_clearances (
  id                     TEXT PRIMARY KEY,
  organization_id        TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  lease_id               TEXT NOT NULL UNIQUE REFERENCES leases(id) ON DELETE CASCADE,
  status                 TEXT NOT NULL DEFAULT 'cleared' CHECK (status IN ('cleared','refunded')),
  vacate_date            TEXT NOT NULL,
  water_reading          REAL,
  electricity_reading    REAL,
  keys_returned          INTEGER NOT NULL DEFAULT 0,
  damages                TEXT NOT NULL DEFAULT '[]',     -- JSON [{item, cost(cents)}]
  damages_total          INTEGER NOT NULL DEFAULT 0,
  final_water_charge     INTEGER NOT NULL DEFAULT 0,
  outstanding            INTEGER NOT NULL DEFAULT 0,
  credit_balance         INTEGER NOT NULL DEFAULT 0,     -- overpayments that were never applied to a bill
  security_deposit_paid  INTEGER NOT NULL DEFAULT 0,
  utility_deposit_paid   INTEGER NOT NULL DEFAULT 0,
  refund_amount          INTEGER NOT NULL DEFAULT 0,
  amount_owed            INTEGER NOT NULL DEFAULT 0,
  notes                  TEXT,
  cleared_by             TEXT REFERENCES users(id),
  cleared_at             TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  refunded_by            TEXT REFERENCES users(id),
  refunded_at            TEXT,
  refund_method          TEXT,
  refund_reference       TEXT
);

-- CHANGE REQUESTS (caretaker -> landlord) -------------------------------------------
CREATE TABLE change_requests (
  id               TEXT PRIMARY KEY,
  organization_id  TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  requested_by     TEXT NOT NULL REFERENCES users(id),
  entity_type      TEXT,                                  -- unit | tenant | lease | invoice | maintenance | other
  entity_id        TEXT,
  title            TEXT NOT NULL,
  details          TEXT,
  status           TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','declined')),
  response_note    TEXT,
  resolved_by      TEXT REFERENCES users(id),
  resolved_at      TEXT,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_change_requests_org ON change_requests(organization_id, status);
