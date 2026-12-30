-- SmartDesk AI Nexus — Enterprise ITSM Ticket Lifecycle Workflow (SQLite)
-- Migration: 004_enterprise_ticket_workflow.sql
-- Safe, forward-only & additive: preserves ALL existing users, tickets, and FK relationships.

ALTER TABLE tickets ADD COLUMN workflow_stage TEXT NOT NULL DEFAULT 'OPEN'
  CHECK (workflow_stage IN ('OPEN', 'ASSIGNED', 'IN_PROGRESS', 'WAITING_EMPLOYEE', 'RESOLVED_PENDING_ADMIN', 'CLOSED'));
ALTER TABLE tickets ADD COLUMN department TEXT;
ALTER TABLE tickets ADD COLUMN assigned_by_id TEXT REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE tickets ADD COLUMN assigned_at TEXT;
ALTER TABLE tickets ADD COLUMN closed_at TEXT;
ALTER TABLE tickets ADD COLUMN closed_by_id TEXT REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE tickets ADD COLUMN final_email_sent_at TEXT;
ALTER TABLE tickets ADD COLUMN final_email_message_id TEXT;

-- Backfill workflow_stage on existing historical tickets safely
UPDATE tickets SET workflow_stage = 'CLOSED'
WHERE status IN ('Closed', 'Resolved', 'Resolved (Autonomous)') AND workflow_stage = 'OPEN';
UPDATE tickets SET workflow_stage = 'IN_PROGRESS'
WHERE status = 'In Progress' AND workflow_stage = 'OPEN';
UPDATE tickets SET workflow_stage = 'ASSIGNED'
WHERE status = 'Open' AND assigned_agent_id IS NOT NULL AND workflow_stage = 'OPEN';

CREATE INDEX IF NOT EXISTS idx_tickets_workflow_stage ON tickets (workflow_stage);

-- Extend ticket_comments with explicit visibility ('public' | 'internal' | 'agent_admin')
ALTER TABLE ticket_comments ADD COLUMN visibility TEXT NOT NULL DEFAULT 'public'
  CHECK (visibility IN ('public', 'internal', 'agent_admin'));

UPDATE ticket_comments SET visibility = 'internal' WHERE is_internal = 1;

-- Extend notifications with recipient targeting & idempotency deduplication
ALTER TABLE notifications ADD COLUMN recipient_user_id TEXT REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE notifications ADD COLUMN recipient_role TEXT;
ALTER TABLE notifications ADD COLUMN event_type TEXT;
ALTER TABLE notifications ADD COLUMN idempotency_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_idempotency_key
  ON notifications (idempotency_key)
  WHERE idempotency_key IS NOT NULL AND idempotency_key <> '';
CREATE INDEX IF NOT EXISTS idx_notifications_recipient_user
  ON notifications (recipient_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_recipient_role
  ON notifications (recipient_role, created_at DESC);

-- Resolution submission & Admin review history (preserves rejected & approved attempts)
CREATE TABLE IF NOT EXISTS ticket_resolutions (
  id                    TEXT PRIMARY KEY,
  ticket_id             TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  submitted_by_id       TEXT REFERENCES users(id) ON DELETE SET NULL,
  resolution_summary    TEXT NOT NULL,
  troubleshooting_steps TEXT NOT NULL DEFAULT '',
  resolution_notes      TEXT,
  status                TEXT NOT NULL DEFAULT 'pending_admin'
    CHECK (status IN ('pending_admin', 'approved', 'rejected')),
  reviewed_by_id        TEXT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at           TEXT,
  admin_comment         TEXT,
  final_email_subject   TEXT,
  final_email_body      TEXT,
  final_email_recipient TEXT,
  final_email_status    TEXT CHECK (final_email_status IS NULL OR final_email_status IN ('pending', 'sent', 'failed')),
  final_email_sent_at   TEXT,
  final_email_error     TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_ticket_resolutions_ticket_id ON ticket_resolutions (ticket_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ticket_resolutions_status ON ticket_resolutions (status, created_at DESC);

-- Idempotent email delivery audit log (never stores SMTP credentials or passwords)
CREATE TABLE IF NOT EXISTS email_delivery_logs (
  id              TEXT PRIMARY KEY,
  idempotency_key TEXT UNIQUE NOT NULL,
  ticket_id       TEXT REFERENCES tickets(id) ON DELETE SET NULL,
  event_type      TEXT NOT NULL,
  recipient_email TEXT NOT NULL,
  subject         TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'failed')),
  smtp_message_id TEXT,
  error_message   TEXT,
  attempts        INTEGER NOT NULL DEFAULT 1,
  sent_at         TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_email_logs_ticket_id ON email_delivery_logs (ticket_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_email_logs_status ON email_delivery_logs (status, created_at DESC);

CREATE TRIGGER IF NOT EXISTS trg_ticket_resolutions_updated_at AFTER UPDATE ON ticket_resolutions FOR EACH ROW
BEGIN UPDATE ticket_resolutions SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id; END;

CREATE TRIGGER IF NOT EXISTS trg_email_delivery_logs_updated_at AFTER UPDATE ON email_delivery_logs FOR EACH ROW
BEGIN UPDATE email_delivery_logs SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id; END;
