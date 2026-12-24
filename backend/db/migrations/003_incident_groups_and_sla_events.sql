-- Migration: 003_incident_groups_and_sla_events.sql
-- Ensures PostgreSQL schema parity with SQLite dev schema for incident_tickets and sla_events.

CREATE TABLE IF NOT EXISTS incident_tickets (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id UUID NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  ticket_id   UUID NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  added_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (incident_id, ticket_id)
);
CREATE INDEX IF NOT EXISTS idx_incident_tickets_incident ON incident_tickets (incident_id);
CREATE INDEX IF NOT EXISTS idx_incident_tickets_ticket ON incident_tickets (ticket_id);

CREATE TABLE IF NOT EXISTS sla_events (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sla_record_id UUID NOT NULL REFERENCES sla_records(id) ON DELETE CASCADE,
  ticket_id     UUID NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  event_type    TEXT NOT NULL CHECK (event_type IN (
    'created', 'priority_recalculated', 'paused', 'resumed',
    'first_response', 'resolved', 'reopened', 'response_breached', 'resolution_breached'
  )),
  details       TEXT,
  metadata      JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurred_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_sla_events_ticket_id ON sla_events (ticket_id, occurred_at ASC);
CREATE INDEX IF NOT EXISTS idx_sla_events_sla_record_id ON sla_events (sla_record_id);
