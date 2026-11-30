-- Rental & Tenant Management — Cloudflare D1 (SQLite) initial schema
-- Conventions:
--   ids: TEXT (crypto.randomUUID() in the Worker)
--   money: INTEGER minor units (KES cents), e.g. KES 15,000.00 = 1500000
--   timestamps: TEXT ISO-8601 UTC
--   arrays/json: TEXT containing JSON
--   booleans: INTEGER 0/1

PRAGMA foreign_keys = ON;

-- ORGANIZATIONS & USERS ---------------------------------------------------
CREATE TABLE organizations (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  slug        TEXT UNIQUE,
  phone       TEXT,
  email       TEXT,
  logo_url    TEXT,
  plan        TEXT NOT NULL DEFAULT 'free',
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE users (
  id               TEXT PRIMARY KEY,
  organization_id  TEXT REFERENCES organizations(id) ON DELETE SET NULL,
  role             TEXT NOT NULL DEFAULT 'tenant'
                   CHECK (role IN ('super_admin','landlord','manager','tenant')),
  full_name        TEXT NOT NULL,
  email            TEXT UNIQUE,
  phone            TEXT UNIQUE,
  password_hash    TEXT,
  avatar_url       TEXT,
  fcm_token        TEXT,
  is_active        INTEGER NOT NULL DEFAULT 1,
  last_login_at    TEXT,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE sessions (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  refresh_token_hash  TEXT NOT NULL,
  device              TEXT,
  expires_at          TEXT NOT NULL,
  revoked_at          TEXT,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- PROPERTIES & UNITS ------------------------------------------------------
CREATE TABLE properties (
  id               TEXT PRIMARY KEY,
  organization_id  TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name             TEXT NOT NULL,
  address          TEXT NOT NULL,
  city             TEXT,
  county           TEXT,
  property_type    TEXT,
  description      TEXT,
  photos           TEXT NOT NULL DEFAULT '[]',   -- JSON array of R2 keys
  is_active        INTEGER NOT NULL DEFAULT 1,
  created_by       TEXT REFERENCES users(id),
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE units (
  id              TEXT PRIMARY KEY,
  property_id     TEXT NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  unit_number     TEXT NOT NULL,
  floor           TEXT,
  bedrooms        REAL NOT NULL DEFAULT 0,
  bathrooms       REAL NOT NULL DEFAULT 0,
  size_sqm        REAL,
  rent_amount     INTEGER NOT NULL,
  deposit_amount  INTEGER NOT NULL DEFAULT 0,
  status          TEXT NOT NULL DEFAULT 'vacant'
                  CHECK (status IN ('vacant','occupied','maintenance','reserved')),
  amenities       TEXT NOT NULL DEFAULT '[]',
  notes           TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (property_id, unit_number)
);

-- TENANTS & LEASES --------------------------------------------------------
CREATE TABLE tenants (
  id               TEXT PRIMARY KEY,
  user_id          TEXT UNIQUE REFERENCES users(id) ON DELETE SET NULL,
  organization_id  TEXT NOT NULL REFERENCES organizations(id),
  national_id      TEXT,
  kra_pin          TEXT,
  emergency_name   TEXT,
  emergency_phone  TEXT,
  occupation       TEXT,
  notes            TEXT,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE leases (
  id                  TEXT PRIMARY KEY,
  organization_id     TEXT NOT NULL REFERENCES organizations(id),
  unit_id             TEXT NOT NULL REFERENCES units(id),
  tenant_id           TEXT NOT NULL REFERENCES tenants(id),
  start_date          TEXT NOT NULL,
  end_date            TEXT NOT NULL,
  rent_amount         INTEGER NOT NULL,
  deposit_amount      INTEGER NOT NULL,
  deposit_paid        INTEGER NOT NULL DEFAULT 0,
  payment_day         INTEGER NOT NULL DEFAULT 1 CHECK (payment_day BETWEEN 1 AND 28),
  status              TEXT NOT NULL DEFAULT 'draft'
                      CHECK (status IN ('draft','active','expired','terminated','renewed')),
  signed_at           TEXT,
  terminated_at       TEXT,
  termination_reason  TEXT,
  document_key        TEXT,                        -- R2 key
  terms               TEXT,
  created_by          TEXT REFERENCES users(id),
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (end_date > start_date)
);

-- Only one active lease per unit
CREATE UNIQUE INDEX uq_leases_one_active_per_unit
  ON leases(unit_id) WHERE status = 'active';

-- FINANCIALS --------------------------------------------------------------
CREATE TABLE late_fee_rules (
  id               TEXT PRIMARY KEY,
  organization_id  TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  property_id      TEXT REFERENCES properties(id) ON DELETE CASCADE,  -- NULL = org default
  grace_days       INTEGER NOT NULL DEFAULT 5,
  fee_type         TEXT NOT NULL DEFAULT 'flat' CHECK (fee_type IN ('flat','percent')),
  fee_value        INTEGER NOT NULL DEFAULT 0,   -- cents if flat, basis points if percent
  max_fee          INTEGER,
  is_active        INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE invoices (
  id               TEXT PRIMARY KEY,
  organization_id  TEXT NOT NULL REFERENCES organizations(id),
  lease_id         TEXT NOT NULL REFERENCES leases(id),
  invoice_number   TEXT NOT NULL UNIQUE,
  amount           INTEGER NOT NULL,
  late_fee         INTEGER NOT NULL DEFAULT 0,
  total_amount     INTEGER GENERATED ALWAYS AS (amount + late_fee) STORED,
  amount_paid      INTEGER NOT NULL DEFAULT 0,
  due_date         TEXT NOT NULL,
  period_start     TEXT,
  period_end       TEXT,
  status           TEXT NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('draft','pending','partial','paid','overdue','cancelled')),
  notes            TEXT,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  -- prevents the cron job from double-generating an invoice for a period
  UNIQUE (lease_id, period_start)
);

CREATE TABLE payments (
  id               TEXT PRIMARY KEY,
  organization_id  TEXT NOT NULL REFERENCES organizations(id),
  invoice_id       TEXT REFERENCES invoices(id),
  lease_id         TEXT NOT NULL REFERENCES leases(id),
  amount           INTEGER NOT NULL CHECK (amount > 0),
  payment_method   TEXT NOT NULL
                   CHECK (payment_method IN ('mpesa','bank_transfer','card','cash','other')),
  transaction_ref  TEXT,
  receipt_number   TEXT UNIQUE,
  paid_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  recorded_by      TEXT REFERENCES users(id),
  notes            TEXT,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Same M-Pesa receipt can never be recorded twice
CREATE UNIQUE INDEX uq_payments_mpesa_ref
  ON payments(transaction_ref) WHERE payment_method = 'mpesa' AND transaction_ref IS NOT NULL;

CREATE TABLE mpesa_transactions (
  id                    TEXT PRIMARY KEY,
  organization_id       TEXT NOT NULL REFERENCES organizations(id),
  invoice_id            TEXT REFERENCES invoices(id),
  user_id               TEXT REFERENCES users(id),
  phone                 TEXT NOT NULL,
  amount                INTEGER NOT NULL,
  merchant_request_id   TEXT,
  checkout_request_id   TEXT UNIQUE,
  mpesa_receipt         TEXT,
  status                TEXT NOT NULL DEFAULT 'initiated'
                        CHECK (status IN ('initiated','success','failed','cancelled','timeout')),
  result_code           INTEGER,
  result_desc           TEXT,
  raw_callback          TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE expenses (
  id               TEXT PRIMARY KEY,
  organization_id  TEXT NOT NULL REFERENCES organizations(id),
  property_id      TEXT REFERENCES properties(id),
  category         TEXT,
  amount           INTEGER NOT NULL,
  description      TEXT,
  expense_date     TEXT NOT NULL,
  receipt_key      TEXT,
  created_by       TEXT REFERENCES users(id),
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- MAINTENANCE -------------------------------------------------------------
CREATE TABLE maintenance_requests (
  id               TEXT PRIMARY KEY,
  organization_id  TEXT NOT NULL REFERENCES organizations(id),
  unit_id          TEXT NOT NULL REFERENCES units(id),
  tenant_id        TEXT REFERENCES tenants(id),
  tracking_number  TEXT UNIQUE,
  title            TEXT NOT NULL,
  description      TEXT,
  category         TEXT,
  priority         TEXT NOT NULL DEFAULT 'medium'
                   CHECK (priority IN ('low','medium','high','emergency')),
  status           TEXT NOT NULL DEFAULT 'open'
                   CHECK (status IN ('open','assigned','in_progress','on_hold','completed','cancelled')),
  photos           TEXT NOT NULL DEFAULT '[]',
  assigned_to      TEXT REFERENCES users(id),
  estimated_cost   INTEGER,
  actual_cost      INTEGER,
  rating           INTEGER CHECK (rating BETWEEN 1 AND 5),
  completed_at     TEXT,
  created_by       TEXT REFERENCES users(id),
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE maintenance_events (
  id            TEXT PRIMARY KEY,
  request_id    TEXT NOT NULL REFERENCES maintenance_requests(id) ON DELETE CASCADE,
  actor_id      TEXT REFERENCES users(id),
  from_status   TEXT,
  to_status     TEXT,
  note          TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- DOCUMENTS & COMMUNICATION -----------------------------------------------
CREATE TABLE documents (
  id               TEXT PRIMARY KEY,
  organization_id  TEXT NOT NULL REFERENCES organizations(id),
  related_type     TEXT CHECK (related_type IN ('lease','id','inspection','receipt','notice','other')),
  related_id       TEXT,
  name             TEXT NOT NULL,
  file_key         TEXT NOT NULL,                -- R2 object key
  file_size        INTEGER,
  mime_type        TEXT,
  uploaded_by      TEXT REFERENCES users(id),
  expires_at       TEXT,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE notifications (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title       TEXT NOT NULL,
  body        TEXT,
  type        TEXT,
  data        TEXT,                              -- JSON
  is_read     INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE messages (
  id               TEXT PRIMARY KEY,
  organization_id  TEXT NOT NULL REFERENCES organizations(id),
  sender_id        TEXT NOT NULL REFERENCES users(id),
  recipient_id     TEXT REFERENCES users(id),
  unit_id          TEXT REFERENCES units(id),
  body             TEXT NOT NULL,
  attachments      TEXT NOT NULL DEFAULT '[]',
  is_read          INTEGER NOT NULL DEFAULT 0,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE audit_logs (
  id               TEXT PRIMARY KEY,
  organization_id  TEXT,
  user_id          TEXT,
  action           TEXT NOT NULL,                -- e.g. 'payment.create'
  entity_type      TEXT,
  entity_id        TEXT,
  before_json      TEXT,
  after_json       TEXT,
  ip               TEXT,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- INDEXES -----------------------------------------------------------------
CREATE INDEX idx_users_org            ON users(organization_id);
CREATE INDEX idx_sessions_user        ON sessions(user_id);
CREATE INDEX idx_properties_org       ON properties(organization_id);
CREATE INDEX idx_units_property       ON units(property_id);
CREATE INDEX idx_units_status         ON units(status);
CREATE INDEX idx_tenants_org          ON tenants(organization_id);
CREATE INDEX idx_leases_org           ON leases(organization_id);
CREATE INDEX idx_leases_tenant        ON leases(tenant_id);
CREATE INDEX idx_leases_unit          ON leases(unit_id);
CREATE INDEX idx_leases_end           ON leases(end_date);
CREATE INDEX idx_invoices_lease       ON invoices(lease_id);
CREATE INDEX idx_invoices_org_status  ON invoices(organization_id, status);
CREATE INDEX idx_invoices_due         ON invoices(due_date);
CREATE INDEX idx_payments_invoice     ON payments(invoice_id);
CREATE INDEX idx_payments_lease       ON payments(lease_id);
CREATE INDEX idx_mpesa_invoice        ON mpesa_transactions(invoice_id);
CREATE INDEX idx_maint_unit           ON maintenance_requests(unit_id);
CREATE INDEX idx_maint_org_status     ON maintenance_requests(organization_id, status);
CREATE INDEX idx_documents_related    ON documents(related_type, related_id);
CREATE INDEX idx_notifications_user   ON notifications(user_id, is_read);
CREATE INDEX idx_messages_recipient   ON messages(recipient_id, is_read);
CREATE INDEX idx_audit_entity         ON audit_logs(entity_type, entity_id);
