-- SmartDesk AI Nexus — Secure Registration & Email OTP Verification (SQLite)
-- Migration: 003_registration_email_verification.sql
-- Safe & additive: preserves ALL existing user accounts (defaults existing users to email_verified = 1).
-- NOTE: Does NOT add a UNIQUE index on users(employee_code) because pre-existing local data in
-- backend/data/smartdesk.db may contain duplicate legacy employee_code values. Duplicate employee IDs
-- are enforced atomically on pending_registrations (UNIQUE employee_code_norm) and in transactions
-- against both users and pending_registrations.

ALTER TABLE users ADD COLUMN username TEXT;
ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 1 CHECK (email_verified IN (0, 1));
ALTER TABLE users ADD COLUMN email_verified_at TEXT;

UPDATE users
SET email_verified_at = created_at
WHERE email_verified = 1 AND email_verified_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_unique
  ON users (LOWER(username))
  WHERE username IS NOT NULL AND username <> '';

CREATE TABLE IF NOT EXISTS pending_registrations (
  id                 TEXT PRIMARY KEY,
  full_name          TEXT NOT NULL,
  username           TEXT NOT NULL,
  username_norm      TEXT UNIQUE NOT NULL,
  email              TEXT NOT NULL,
  email_norm         TEXT UNIQUE NOT NULL,
  department         TEXT NOT NULL,
  employee_code      TEXT NOT NULL,
  employee_code_norm TEXT UNIQUE NOT NULL,
  password_hash      TEXT NOT NULL,
  otp_hash           TEXT NOT NULL,
  otp_salt           TEXT NOT NULL,
  otp_expires_at     TEXT NOT NULL,
  attempts           INTEGER NOT NULL DEFAULT 0,
  max_attempts       INTEGER NOT NULL DEFAULT 5,
  resend_count       INTEGER NOT NULL DEFAULT 0,
  max_resends        INTEGER NOT NULL DEFAULT 3,
  last_sent_at       TEXT NOT NULL,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_pending_reg_expires_at ON pending_registrations (otp_expires_at);
