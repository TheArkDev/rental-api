-- Phase 4+: invite codes, payment kinds, tenant-scoped documents, announcements.

-- Short one-time codes (SMS friendly) alongside the long reset token
ALTER TABLE password_resets ADD COLUMN code_hash TEXT;
ALTER TABLE password_resets ADD COLUMN attempts  INTEGER NOT NULL DEFAULT 0;

-- 'rent' (against an invoice), 'deposit' (security deposit received)
ALTER TABLE payments ADD COLUMN kind TEXT NOT NULL DEFAULT 'rent';

-- Documents can belong to / be shared with one tenant
ALTER TABLE documents ADD COLUMN tenant_id TEXT REFERENCES tenants(id);

CREATE TABLE announcements (
  id               TEXT PRIMARY KEY,
  organization_id  TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  property_id      TEXT REFERENCES properties(id) ON DELETE CASCADE,   -- NULL = whole organization
  title            TEXT NOT NULL,
  body             TEXT NOT NULL,
  created_by       TEXT REFERENCES users(id),
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX idx_announcements_org     ON announcements(organization_id, created_at);
CREATE INDEX idx_documents_tenant      ON documents(tenant_id);
CREATE INDEX idx_payments_org_paid     ON payments(organization_id, paid_at);
CREATE INDEX idx_expenses_org_date     ON expenses(organization_id, expense_date);
CREATE INDEX idx_late_fee_rules_org    ON late_fee_rules(organization_id);
CREATE INDEX idx_maint_tenant          ON maintenance_requests(tenant_id);
CREATE INDEX idx_messages_org_created  ON messages(organization_id, created_at);
