-- SmartDesk AI Nexus — Unified SQLite Schema (Temporary Development Setup)
-- Mirrors PostgreSQL migration 001_initial_schema.sql for seamless future migration.
-- Uses UTC ISO-8601 TEXT timestamps, TEXT UUID primary keys, strict foreign keys & CHECK constraints.

PRAGMA foreign_keys = ON;

-- 1. ROLES
CREATE TABLE IF NOT EXISTS roles (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT UNIQUE NOT NULL CHECK (name IN ('employee', 'agent', 'admin')),
  description TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- 2. USERS
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  full_name     TEXT NOT NULL,
  department    TEXT NOT NULL DEFAULT 'General',
  employee_code TEXT,
  role_id       INTEGER NOT NULL REFERENCES roles(id) ON DELETE RESTRICT,
  is_active     INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  last_login_at TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_users_email ON users (LOWER(email));
CREATE INDEX IF NOT EXISTS idx_users_role_id ON users (role_id);

-- 3. SESSIONS (opaque CSPRNG tokens stored SHA-256 hashed)
CREATE TABLE IF NOT EXISTS sessions (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  TEXT UNIQUE NOT NULL,
  expires_at  TEXT NOT NULL,
  revoked_at  TEXT,
  ip_address  TEXT,
  user_agent  TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions (expires_at);

-- 4. TRANSCRIPTS (raw_text & word_timestamps MUST be PII-redacted before insert)
CREATE TABLE IF NOT EXISTS transcripts (
  id               TEXT PRIMARY KEY,
  user_id          TEXT REFERENCES users(id) ON DELETE SET NULL,
  file_name        TEXT NOT NULL,
  mime_type        TEXT,
  file_size_bytes  INTEGER,
  storage_key      TEXT,
  audio_anonymized INTEGER NOT NULL DEFAULT 0 CHECK (audio_anonymized IN (0, 1)),
  raw_text         TEXT NOT NULL,
  language         TEXT,
  duration_seconds REAL,
  word_timestamps  TEXT NOT NULL DEFAULT '[]',
  redaction_stats  TEXT NOT NULL DEFAULT '{}',
  provider         TEXT,
  model            TEXT,
  status           TEXT NOT NULL DEFAULT 'Success',
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_transcripts_user_id ON transcripts (user_id);
CREATE INDEX IF NOT EXISTS idx_transcripts_created_at ON transcripts (created_at DESC);

-- 5. INCIDENTS
CREATE TABLE IF NOT EXISTS incidents (
  id               TEXT PRIMARY KEY,
  incident_key     TEXT UNIQUE NOT NULL,
  title            TEXT NOT NULL,
  category         TEXT NOT NULL,
  severity         TEXT NOT NULL CHECK (severity IN ('Normal', 'Major Warning', 'Critical Outage')),
  status           TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'Investigating', 'Resolved')),
  window_minutes   INTEGER NOT NULL DEFAULT 60,
  ticket_count     INTEGER NOT NULL DEFAULT 0,
  primary_symptom  TEXT,
  suggested_action TEXT,
  metadata         TEXT NOT NULL DEFAULT '{}',
  detected_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  resolved_at      TEXT,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_incidents_status ON incidents (status);
CREATE INDEX IF NOT EXISTS idx_incidents_category ON incidents (category);

-- 6. TICKETS
CREATE TABLE IF NOT EXISTS tickets (
  id                   TEXT PRIMARY KEY,
  ticket_number        TEXT UNIQUE NOT NULL,
  requester_id         TEXT REFERENCES users(id) ON DELETE SET NULL,
  requester_name       TEXT,
  requester_email      TEXT,
  requester_phone      TEXT,
  employee_code        TEXT,
  transcript_id        TEXT REFERENCES transcripts(id) ON DELETE SET NULL,
  incident_id          TEXT REFERENCES incidents(id) ON DELETE SET NULL,
  title                TEXT NOT NULL,
  description          TEXT NOT NULL,
  category             TEXT NOT NULL CHECK (category IN (
    'Networking', 'Hardware', 'Email & Collaboration', 'Application Support',
    'Infrastructure', 'Cybersecurity', 'Management', 'Accounts'
  )),
  priority             TEXT NOT NULL DEFAULT 'Medium' CHECK (priority IN ('Critical', 'High', 'Medium', 'Low')),
  status               TEXT NOT NULL DEFAULT 'Open' CHECK (status IN (
    'Open', 'Pending', 'In Progress', 'Resolved', 'Resolved (Autonomous)', 'Closed'
  )),
  assigned_team        TEXT NOT NULL DEFAULT 'Application Support Team',
  assigned_agent_id    TEXT REFERENCES users(id) ON DELETE SET NULL,
  sentiment            TEXT NOT NULL DEFAULT 'Neutral' CHECK (sentiment IN ('Positive', 'Neutral', 'Frustrated', 'Angry')),
  customer_emotion     TEXT NOT NULL DEFAULT 'Calm',
  summary              TEXT,
  suggested_resolution TEXT,
  resolution_notes     TEXT,
  can_auto_resolve     INTEGER NOT NULL DEFAULT 0 CHECK (can_auto_resolve IN (0, 1)),
  runbook_action       TEXT NOT NULL DEFAULT 'none' CHECK (runbook_action IN (
    'flush_dns_vpn', 'okta_password_reset', 'restart_service', 'reprovision_email', 'none'
  )),
  runbook_status       TEXT NOT NULL DEFAULT 'Ready',
  extraction_source    TEXT NOT NULL DEFAULT 'manual',
  extraction_model     TEXT,
  is_heuristic         INTEGER NOT NULL DEFAULT 0 CHECK (is_heuristic IN (0, 1)),
  idempotency_key      TEXT UNIQUE,
  archived_at          TEXT,
  created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_tickets_requester_id ON tickets (requester_id);
CREATE INDEX IF NOT EXISTS idx_tickets_assigned_agent_id ON tickets (assigned_agent_id);
CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets (status);
CREATE INDEX IF NOT EXISTS idx_tickets_priority ON tickets (priority);
CREATE INDEX IF NOT EXISTS idx_tickets_category ON tickets (category);
CREATE INDEX IF NOT EXISTS idx_tickets_created_at ON tickets (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tickets_archived_at ON tickets (archived_at);

-- 7. INCIDENT GROUPS (many-to-many link between incidents and correlated tickets)
CREATE TABLE IF NOT EXISTS incident_tickets (
  id          TEXT PRIMARY KEY,
  incident_id TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  ticket_id   TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  added_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (incident_id, ticket_id)
);
CREATE INDEX IF NOT EXISTS idx_incident_tickets_incident ON incident_tickets (incident_id);
CREATE INDEX IF NOT EXISTS idx_incident_tickets_ticket ON incident_tickets (ticket_id);

-- 8. TICKET COMMENTS
CREATE TABLE IF NOT EXISTS ticket_comments (
  id          TEXT PRIMARY KEY,
  ticket_id   TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  author_id   TEXT REFERENCES users(id) ON DELETE SET NULL,
  body        TEXT NOT NULL,
  is_internal INTEGER NOT NULL DEFAULT 0 CHECK (is_internal IN (0, 1)),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_ticket_comments_ticket_id ON ticket_comments (ticket_id, created_at ASC);

-- 9. TICKET ASSIGNMENTS
CREATE TABLE IF NOT EXISTS ticket_assignments (
  id               TEXT PRIMARY KEY,
  ticket_id        TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  assigned_team    TEXT NOT NULL,
  assigned_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  assigned_by_id   TEXT REFERENCES users(id) ON DELETE SET NULL,
  reason           TEXT,
  is_current       INTEGER NOT NULL DEFAULT 1 CHECK (is_current IN (0, 1)),
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_ticket_assignments_ticket_id ON ticket_assignments (ticket_id, created_at DESC);

-- 10. SLA RECORDS
CREATE TABLE IF NOT EXISTS sla_records (
  id                    TEXT PRIMARY KEY,
  ticket_id             TEXT UNIQUE NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  priority              TEXT NOT NULL CHECK (priority IN ('Critical', 'High', 'Medium', 'Low')),
  response_target_min   INTEGER NOT NULL,
  resolution_target_min INTEGER NOT NULL,
  started_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  response_due_at       TEXT NOT NULL,
  resolution_due_at     TEXT NOT NULL,
  first_responded_at    TEXT,
  resolved_at           TEXT,
  paused_at             TEXT,
  pause_reason          TEXT,
  total_paused_seconds  INTEGER NOT NULL DEFAULT 0,
  response_breached     INTEGER NOT NULL DEFAULT 0 CHECK (response_breached IN (0, 1)),
  resolution_breached   INTEGER NOT NULL DEFAULT 0 CHECK (resolution_breached IN (0, 1)),
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_sla_records_resolution_due ON sla_records (resolution_due_at);
CREATE INDEX IF NOT EXISTS idx_sla_records_breached ON sla_records (resolution_breached, response_breached);

-- 11. SLA EVENTS (lifecycle audit events: created, paused, resumed, recalculated, first_response, resolved, reopened, breached)
CREATE TABLE IF NOT EXISTS sla_events (
  id            TEXT PRIMARY KEY,
  sla_record_id TEXT NOT NULL REFERENCES sla_records(id) ON DELETE CASCADE,
  ticket_id     TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  event_type    TEXT NOT NULL CHECK (event_type IN (
    'created', 'priority_recalculated', 'paused', 'resumed',
    'first_response', 'resolved', 'reopened', 'response_breached', 'resolution_breached'
  )),
  details       TEXT,
  metadata      TEXT NOT NULL DEFAULT '{}',
  occurred_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_sla_events_ticket_id ON sla_events (ticket_id, occurred_at ASC);
CREATE INDEX IF NOT EXISTS idx_sla_events_sla_record_id ON sla_events (sla_record_id);

-- 12. TICKET STATUS HISTORY
CREATE TABLE IF NOT EXISTS ticket_status_history (
  id            TEXT PRIMARY KEY,
  ticket_id     TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  from_status   TEXT,
  to_status     TEXT NOT NULL,
  changed_by_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  note          TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_status_history_ticket_id ON ticket_status_history (ticket_id, created_at ASC);

-- 13. RUNBOOK EXECUTIONS
CREATE TABLE IF NOT EXISTS runbook_executions (
  id             TEXT PRIMARY KEY,
  ticket_id      TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  executed_by_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  runbook_action TEXT NOT NULL,
  runbook_name   TEXT NOT NULL,
  execution_mode TEXT NOT NULL DEFAULT 'simulated' CHECK (execution_mode IN ('simulated', 'dry_run', 'live')),
  status         TEXT NOT NULL CHECK (status IN ('Pending', 'Running', 'Success', 'Failed')),
  action_steps   TEXT NOT NULL DEFAULT '[]',
  output_summary TEXT,
  started_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  completed_at   TEXT,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_runbook_executions_ticket_id ON runbook_executions (ticket_id, created_at DESC);

-- 14. AUDIT LOGS
CREATE TABLE IF NOT EXISTS audit_logs (
  id            TEXT PRIMARY KEY,
  ticket_id     TEXT REFERENCES tickets(id) ON DELETE SET NULL,
  ticket_number TEXT,
  action        TEXT NOT NULL,
  actor_id      TEXT REFERENCES users(id) ON DELETE SET NULL,
  actor_label   TEXT NOT NULL,
  request_id    TEXT,
  details       TEXT,
  metadata      TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_ticket_id ON audit_logs (ticket_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs (action);

-- 15. NOTIFICATIONS
CREATE TABLE IF NOT EXISTS notifications (
  id               TEXT PRIMARY KEY,
  ticket_id        TEXT REFERENCES tickets(id) ON DELETE SET NULL,
  incident_id      TEXT REFERENCES incidents(id) ON DELETE SET NULL,
  created_by_id    TEXT REFERENCES users(id) ON DELETE SET NULL,
  channel          TEXT NOT NULL CHECK (channel IN ('portal_banner', 'email', 'slack', 'teams', 'system')),
  severity         TEXT NOT NULL DEFAULT 'Info' CHECK (severity IN ('Info', 'Medium', 'High', 'Critical')),
  title            TEXT NOT NULL,
  message          TEXT NOT NULL,
  affected_service TEXT,
  delivery_status  TEXT NOT NULL DEFAULT 'Stored' CHECK (delivery_status IN ('Stored', 'Pending', 'Sent', 'Skipped', 'Failed')),
  metadata         TEXT NOT NULL DEFAULT '{}',
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_notifications_channel_created ON notifications (channel, created_at DESC);

-- Automatic updated_at triggers
CREATE TRIGGER IF NOT EXISTS trg_roles_updated_at AFTER UPDATE ON roles FOR EACH ROW
BEGIN UPDATE roles SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id; END;

CREATE TRIGGER IF NOT EXISTS trg_users_updated_at AFTER UPDATE ON users FOR EACH ROW
BEGIN UPDATE users SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id; END;

CREATE TRIGGER IF NOT EXISTS trg_sessions_updated_at AFTER UPDATE ON sessions FOR EACH ROW
BEGIN UPDATE sessions SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id; END;

CREATE TRIGGER IF NOT EXISTS trg_transcripts_updated_at AFTER UPDATE ON transcripts FOR EACH ROW
BEGIN UPDATE transcripts SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id; END;

CREATE TRIGGER IF NOT EXISTS trg_incidents_updated_at AFTER UPDATE ON incidents FOR EACH ROW
BEGIN UPDATE incidents SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id; END;

CREATE TRIGGER IF NOT EXISTS trg_tickets_updated_at AFTER UPDATE ON tickets FOR EACH ROW
BEGIN UPDATE tickets SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id; END;

CREATE TRIGGER IF NOT EXISTS trg_ticket_comments_updated_at AFTER UPDATE ON ticket_comments FOR EACH ROW
BEGIN UPDATE ticket_comments SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id; END;

CREATE TRIGGER IF NOT EXISTS trg_ticket_assignments_updated_at AFTER UPDATE ON ticket_assignments FOR EACH ROW
BEGIN UPDATE ticket_assignments SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id; END;

CREATE TRIGGER IF NOT EXISTS trg_sla_records_updated_at AFTER UPDATE ON sla_records FOR EACH ROW
BEGIN UPDATE sla_records SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id; END;

CREATE TRIGGER IF NOT EXISTS trg_ticket_status_history_updated_at AFTER UPDATE ON ticket_status_history FOR EACH ROW
BEGIN UPDATE ticket_status_history SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id; END;

CREATE TRIGGER IF NOT EXISTS trg_runbook_executions_updated_at AFTER UPDATE ON runbook_executions FOR EACH ROW
BEGIN UPDATE runbook_executions SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id; END;

CREATE TRIGGER IF NOT EXISTS trg_audit_logs_updated_at AFTER UPDATE ON audit_logs FOR EACH ROW
BEGIN UPDATE audit_logs SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id; END;

CREATE TRIGGER IF NOT EXISTS trg_notifications_updated_at AFTER UPDATE ON notifications FOR EACH ROW
BEGIN UPDATE notifications SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id; END;
