-- SmartDesk AI Nexus — Secure Registration & Email OTP Verification (PostgreSQL)
-- Migration: 004_registration_email_verification.sql
-- Safe & additive: preserves ALL existing user accounts (defaults existing users to email_verified = TRUE).

ALTER TABLE users ADD COLUMN IF NOT EXISTS username TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ;

-- Backfill email_verified_at for pre-existing active accounts
UPDATE users
SET email_verified_at = created_at
WHERE email_verified = TRUE AND email_verified_at IS NULL;

-- Case-insensitive uniqueness for non-null usernames
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_unique
  ON users (LOWER(username))
  WHERE username IS NOT NULL AND username <> '';

-- Case-insensitive uniqueness for non-empty employee codes (PostgreSQL clean schema)
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_employee_code_unique
  ON users (UPPER(employee_code))
  WHERE employee_code IS NOT NULL AND employee_code <> '';

-- Pending registrations store unverified sign-ups OUTSIDE `users` until OTP verification succeeds.
-- Normalized UNIQUE columns guarantee race-safe duplicate prevention across concurrent requests.
CREATE TABLE IF NOT EXISTS pending_registrations (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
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
  otp_expires_at     TIMESTAMPTZ NOT NULL,
  attempts           INTEGER NOT NULL DEFAULT 0,
  max_attempts       INTEGER NOT NULL DEFAULT 5,
  resend_count       INTEGER NOT NULL DEFAULT 0,
  max_resends        INTEGER NOT NULL DEFAULT 3,
  last_sent_at       TIMESTAMPTZ NOT NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pending_reg_expires_at ON pending_registrations (otp_expires_at);
