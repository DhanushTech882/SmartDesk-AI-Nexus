-- SmartDesk AI Nexus — Phase 1 Unified Normalized PostgreSQL Schema
-- Migration: 001_initial_schema.sql
-- Safe & idempotent (uses CREATE TABLE/INDEX IF NOT EXISTS)

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Helper trigger for automatic updated_at timestamps (UTC)
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 1. ROLES
CREATE TABLE IF NOT EXISTS roles (
  id          SMALLSERIAL PRIMARY KEY,
  name        TEXT UNIQUE NOT NULL CHECK (name IN ('employee', 'agent', 'admin')),
  description TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. USERS
CREATE TABLE IF NOT EXISTS users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  full_name     TEXT NOT NULL,
  department    TEXT NOT NULL DEFAULT 'General',
  employee_code TEXT,
  role_id       SMALLINT NOT NULL REFERENCES roles(id),
  is_active     BOOLEAN NOT NULL DEFAULT TRUE,
  last_login_at TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_users_email ON users (LOWER(email));
CREATE INDEX IF NOT EXISTS idx_users_role_id ON users (role_id);

-- 3. SESSIONS (opaque CSPRNG tokens stored SHA-256 hashed)
CREATE TABLE IF NOT EXISTS sessions (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  TEXT UNIQUE NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  revoked_at  TIMESTAMPTZ,
  ip_address  TEXT,
  user_agent  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions (expires_at);

-- 4. TRANSCRIPTS (raw_text & word_timestamps MUST be PII-redacted before insert)
CREATE TABLE IF NOT EXISTS transcripts (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          UUID REFERENCES users(id) ON DELETE SET NULL,
  file_name        TEXT NOT NULL,
  mime_type        TEXT,
  file_size_bytes  INTEGER,
  storage_key      TEXT, -- internal UUID filename on disk/object store (raw audio restricted)
  audio_anonymized BOOLEAN NOT NULL DEFAULT FALSE,
  raw_text         TEXT NOT NULL,
  language         TEXT,
  duration_seconds NUMERIC(10, 2),
  word_timestamps  JSONB NOT NULL DEFAULT '[]'::jsonb,
  redaction_stats  JSONB NOT NULL DEFAULT '{}'::jsonb,
  provider         TEXT,
  model            TEXT,
  status           TEXT NOT NULL DEFAULT 'Success',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_transcripts_user_id ON transcripts (user_id);
CREATE INDEX IF NOT EXISTS idx_transcripts_created_at ON transcripts (created_at DESC);

-- 5. INCIDENTS (created before tickets so tickets can optionally link to parent incident)
CREATE TABLE IF NOT EXISTS incidents (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_key     TEXT UNIQUE NOT NULL,
  title            TEXT NOT NULL,
  category         TEXT NOT NULL,
  severity         TEXT NOT NULL CHECK (severity IN ('Normal', 'Major Warning', 'Critical Outage')),
  status           TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'Investigating', 'Resolved')),
  window_minutes   INTEGER NOT NULL DEFAULT 60,
  ticket_count     INTEGER NOT NULL DEFAULT 0,
  primary_symptom  TEXT,
  suggested_action TEXT,
  metadata         JSONB NOT NULL DEFAULT '{}'::jsonb,
  detected_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at      TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_incidents_status ON incidents (status);
CREATE INDEX IF NOT EXISTS idx_incidents_category ON incidents (category);

-- 6. TICKETS
CREATE TABLE IF NOT EXISTS tickets (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_number        TEXT UNIQUE NOT NULL,
  requester_id         UUID REFERENCES users(id) ON DELETE SET NULL,
  requester_name       TEXT,
  requester_email      TEXT,
  requester_phone      TEXT,
  employee_code        TEXT,
  transcript_id        UUID REFERENCES transcripts(id) ON DELETE SET NULL,
  incident_id          UUID REFERENCES incidents(id) ON DELETE SET NULL,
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
  assigned_agent_id    UUID REFERENCES users(id) ON DELETE SET NULL,
  sentiment            TEXT NOT NULL DEFAULT 'Neutral' CHECK (sentiment IN ('Positive', 'Neutral', 'Frustrated', 'Angry')),
  customer_emotion     TEXT NOT NULL DEFAULT 'Calm',
  summary              TEXT,
  suggested_resolution TEXT,
  resolution_notes     TEXT,
  can_auto_resolve     BOOLEAN NOT NULL DEFAULT FALSE,
  runbook_action       TEXT NOT NULL DEFAULT 'none' CHECK (runbook_action IN (
    'flush_dns_vpn', 'okta_password_reset', 'restart_service', 'reprovision_email', 'none'
  )),
  runbook_status       TEXT NOT NULL DEFAULT 'Ready',
  extraction_source    TEXT NOT NULL DEFAULT 'manual',
  extraction_model     TEXT,
  is_heuristic         BOOLEAN NOT NULL DEFAULT FALSE,
  idempotency_key      TEXT UNIQUE,
  archived_at          TIMESTAMPTZ,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_tickets_requester_id ON tickets (requester_id);
CREATE INDEX IF NOT EXISTS idx_tickets_assigned_agent_id ON tickets (assigned_agent_id);
CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets (status);
CREATE INDEX IF NOT EXISTS idx_tickets_priority ON tickets (priority);
CREATE INDEX IF NOT EXISTS idx_tickets_category ON tickets (category);
CREATE INDEX IF NOT EXISTS idx_tickets_created_at ON tickets (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tickets_archived_at ON tickets (archived_at) WHERE archived_at IS NULL;

-- 7. TICKET COMMENTS
CREATE TABLE IF NOT EXISTS ticket_comments (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id   UUID NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  author_id   UUID REFERENCES users(id) ON DELETE SET NULL,
  body        TEXT NOT NULL,
  is_internal BOOLEAN NOT NULL DEFAULT FALSE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ticket_comments_ticket_id ON ticket_comments (ticket_id, created_at ASC);

-- 8. TICKET ASSIGNMENTS (history of agent/team assignments)
CREATE TABLE IF NOT EXISTS ticket_assignments (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id        UUID NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  assigned_team    TEXT NOT NULL,
  assigned_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  assigned_by_id   UUID REFERENCES users(id) ON DELETE SET NULL,
  reason           TEXT,
  is_current       BOOLEAN NOT NULL DEFAULT TRUE,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ticket_assignments_ticket_id ON ticket_assignments (ticket_id, created_at DESC);

-- 9. SLA RECORDS (separate response & resolution SLA with UTC tracking + pause/resume)
CREATE TABLE IF NOT EXISTS sla_records (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id            UUID UNIQUE NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  priority             TEXT NOT NULL CHECK (priority IN ('Critical', 'High', 'Medium', 'Low')),
  response_target_min  INTEGER NOT NULL,
  resolution_target_min INTEGER NOT NULL,
  started_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  response_due_at      TIMESTAMPTZ NOT NULL,
  resolution_due_at    TIMESTAMPTZ NOT NULL,
  first_responded_at   TIMESTAMPTZ,
  resolved_at          TIMESTAMPTZ,
  paused_at            TIMESTAMPTZ,
  pause_reason         TEXT,
  total_paused_seconds INTEGER NOT NULL DEFAULT 0,
  response_breached    BOOLEAN NOT NULL DEFAULT FALSE,
  resolution_breached  BOOLEAN NOT NULL DEFAULT FALSE,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_sla_records_resolution_due ON sla_records (resolution_due_at);
CREATE INDEX IF NOT EXISTS idx_sla_records_breached ON sla_records (resolution_breached, response_breached);

-- 10. TICKET STATUS HISTORY (audit of every lifecycle transition)
CREATE TABLE IF NOT EXISTS ticket_status_history (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id     UUID NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  from_status   TEXT,
  to_status     TEXT NOT NULL,
  changed_by_id UUID REFERENCES users(id) ON DELETE SET NULL,
  note          TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_status_history_ticket_id ON ticket_status_history (ticket_id, created_at ASC);

-- 11. RUNBOOK EXECUTIONS
CREATE TABLE IF NOT EXISTS runbook_executions (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id       UUID NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  executed_by_id  UUID REFERENCES users(id) ON DELETE SET NULL,
  runbook_action  TEXT NOT NULL,
  runbook_name    TEXT NOT NULL,
  execution_mode  TEXT NOT NULL DEFAULT 'simulated' CHECK (execution_mode IN ('simulated', 'dry_run', 'live')),
  status          TEXT NOT NULL CHECK (status IN ('Pending', 'Running', 'Success', 'Failed')),
  action_steps    JSONB NOT NULL DEFAULT '[]'::jsonb,
  output_summary  TEXT,
  started_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at    TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_runbook_executions_ticket_id ON runbook_executions (ticket_id, created_at DESC);

-- 12. AUDIT LOGS (append-only, redacted details)
CREATE TABLE IF NOT EXISTS audit_logs (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id     UUID REFERENCES tickets(id) ON DELETE SET NULL,
  ticket_number TEXT,
  action        TEXT NOT NULL,
  actor_id      UUID REFERENCES users(id) ON DELETE SET NULL,
  actor_label   TEXT NOT NULL,
  request_id    TEXT,
  details       TEXT,
  metadata      JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_ticket_id ON audit_logs (ticket_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs (action);

-- 13. NOTIFICATIONS (broadcast advisories & email/webhook delivery records)
CREATE TABLE IF NOT EXISTS notifications (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id        UUID REFERENCES tickets(id) ON DELETE SET NULL,
  incident_id      UUID REFERENCES incidents(id) ON DELETE SET NULL,
  created_by_id    UUID REFERENCES users(id) ON DELETE SET NULL,
  channel          TEXT NOT NULL CHECK (channel IN ('portal_banner', 'email', 'slack', 'teams', 'system')),
  severity         TEXT NOT NULL DEFAULT 'Info' CHECK (severity IN ('Info', 'Medium', 'High', 'Critical')),
  title            TEXT NOT NULL,
  message          TEXT NOT NULL,
  affected_service TEXT,
  delivery_status  TEXT NOT NULL DEFAULT 'Stored' CHECK (delivery_status IN ('Stored', 'Pending', 'Sent', 'Skipped', 'Failed')),
  metadata         JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_notifications_channel_created ON notifications (channel, created_at DESC);

-- Attach updated_at triggers safely
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'roles', 'users', 'sessions', 'transcripts', 'incidents', 'tickets',
    'ticket_comments', 'ticket_assignments', 'sla_records',
    'ticket_status_history', 'runbook_executions', 'audit_logs', 'notifications'
  ] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_%I_updated_at ON %I;', tbl, tbl);
    EXECUTE format('CREATE TRIGGER trg_%I_updated_at BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_updated_at();', tbl, tbl);
  END LOOP;
END $$;
