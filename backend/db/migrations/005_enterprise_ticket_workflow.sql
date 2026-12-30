-- SmartDesk AI Nexus — Enterprise ITSM Ticket Lifecycle Workflow (PostgreSQL)
-- Migration: 005_enterprise_ticket_workflow.sql
-- Safe, forward-only & additive mirror of SQLite migration 004.

ALTER TABLE tickets ADD COLUMN IF NOT EXISTS workflow_stage TEXT NOT NULL DEFAULT 'OPEN';
ALTER TABLE tickets DROP CONSTRAINT IF EXISTS chk_tickets_workflow_stage;
ALTER TABLE tickets ADD CONSTRAINT chk_tickets_workflow_stage
  CHECK (workflow_stage IN ('OPEN', 'ASSIGNED', 'IN_PROGRESS', 'WAITING_EMPLOYEE', 'RESOLVED_PENDING_ADMIN', 'CLOSED'));
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS department TEXT;
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS assigned_by_id UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMPTZ;
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ;
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS closed_by_id UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS final_email_sent_at TIMESTAMPTZ;
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS final_email_message_id TEXT;

UPDATE tickets SET workflow_stage = 'CLOSED'
WHERE status IN ('Closed', 'Resolved', 'Resolved (Autonomous)') AND workflow_stage = 'OPEN';
UPDATE tickets SET workflow_stage = 'IN_PROGRESS'
WHERE status = 'In Progress' AND workflow_stage = 'OPEN';
UPDATE tickets SET workflow_stage = 'ASSIGNED'
WHERE status = 'Open' AND assigned_agent_id IS NOT NULL AND workflow_stage = 'OPEN';

CREATE INDEX IF NOT EXISTS idx_tickets_workflow_stage ON tickets (workflow_stage);

ALTER TABLE ticket_comments ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'public';
ALTER TABLE ticket_comments DROP CONSTRAINT IF EXISTS chk_ticket_comments_visibility;
ALTER TABLE ticket_comments ADD CONSTRAINT chk_ticket_comments_visibility
  CHECK (visibility IN ('public', 'internal', 'agent_admin'));

UPDATE ticket_comments SET visibility = 'internal' WHERE is_internal = TRUE AND visibility <> 'internal';

ALTER TABLE notifications ADD COLUMN IF NOT EXISTS recipient_user_id UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS recipient_role TEXT;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS event_type TEXT;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_idempotency_key
  ON notifications (idempotency_key)
  WHERE idempotency_key IS NOT NULL AND idempotency_key <> '';
CREATE INDEX IF NOT EXISTS idx_notifications_recipient_user
  ON notifications (recipient_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_recipient_role
  ON notifications (recipient_role, created_at DESC);

CREATE TABLE IF NOT EXISTS ticket_resolutions (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id             UUID NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  submitted_by_id       UUID REFERENCES users(id) ON DELETE SET NULL,
  resolution_summary    TEXT NOT NULL,
  troubleshooting_steps TEXT NOT NULL DEFAULT '',
  resolution_notes      TEXT,
  status                TEXT NOT NULL DEFAULT 'pending_admin'
    CHECK (status IN ('pending_admin', 'approved', 'rejected')),
  reviewed_by_id        UUID REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at           TIMESTAMPTZ,
  admin_comment         TEXT,
  final_email_subject   TEXT,
  final_email_body      TEXT,
  final_email_recipient TEXT,
  final_email_status    TEXT CHECK (final_email_status IS NULL OR final_email_status IN ('pending', 'sent', 'failed')),
  final_email_sent_at   TIMESTAMPTZ,
  final_email_error     TEXT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ticket_resolutions_ticket_id ON ticket_resolutions (ticket_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ticket_resolutions_status ON ticket_resolutions (status, created_at DESC);

CREATE TABLE IF NOT EXISTS email_delivery_logs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key TEXT UNIQUE NOT NULL,
  ticket_id       UUID REFERENCES tickets(id) ON DELETE SET NULL,
  event_type      TEXT NOT NULL,
  recipient_email TEXT NOT NULL,
  subject         TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'failed')),
  smtp_message_id TEXT,
  error_message   TEXT,
  attempts        INTEGER NOT NULL DEFAULT 1,
  sent_at         TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_email_logs_ticket_id ON email_delivery_logs (ticket_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_email_logs_status ON email_delivery_logs (status, created_at DESC);

DROP TRIGGER IF EXISTS trg_ticket_resolutions_updated_at ON ticket_resolutions;
CREATE TRIGGER trg_ticket_resolutions_updated_at BEFORE UPDATE ON ticket_resolutions
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DROP TRIGGER IF EXISTS trg_email_delivery_logs_updated_at ON email_delivery_logs;
CREATE TRIGGER trg_email_delivery_logs_updated_at BEFORE UPDATE ON email_delivery_logs
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
