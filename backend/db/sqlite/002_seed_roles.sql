-- SQLite Migration: 002_seed_roles.sql
-- Idempotently seeds canonical RBAC roles

INSERT INTO roles (name, description) VALUES
  ('employee', 'Standard employee: can submit issues and access only their own tickets.'),
  ('agent', 'IT Support Agent: can triage, assign, comment on, resolve tickets, and run allowlisted runbooks.'),
  ('admin', 'System / SRE Admin: full platform access including incidents, broadcasts, analytics, audit logs, and archiving.')
ON CONFLICT (name) DO UPDATE SET
  description = excluded.description,
  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now');
