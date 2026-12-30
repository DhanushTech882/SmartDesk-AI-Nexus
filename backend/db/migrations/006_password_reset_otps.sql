-- SmartDesk AI Nexus — Password Reset OTP Tokens (PostgreSQL)
-- Migration: 006_password_reset_otps.sql
-- Safe & additive: stores ONLY salted HMAC-SHA256 OTP hashes and SHA-256 reset token hashes.
-- Plaintext OTPs and reset tokens are never persisted.

CREATE TABLE IF NOT EXISTS password_reset_otps (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email_norm             TEXT UNIQUE NOT NULL,
  otp_hash               TEXT NOT NULL,
  otp_salt               TEXT NOT NULL,
  otp_expires_at         TIMESTAMPTZ NOT NULL,
  attempts               INTEGER NOT NULL DEFAULT 0,
  max_attempts           INTEGER NOT NULL DEFAULT 5,
  resend_count           INTEGER NOT NULL DEFAULT 0,
  max_resends            INTEGER NOT NULL DEFAULT 3,
  last_sent_at           TIMESTAMPTZ NOT NULL,
  reset_token_hash       TEXT,
  reset_token_expires_at TIMESTAMPTZ,
  verified_at            TIMESTAMPTZ,
  used_at                TIMESTAMPTZ,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_password_reset_expires_at ON password_reset_otps (otp_expires_at);
CREATE INDEX IF NOT EXISTS idx_password_reset_user_id ON password_reset_otps (user_id);

DROP TRIGGER IF EXISTS trg_password_reset_otps_updated_at ON password_reset_otps;
CREATE TRIGGER trg_password_reset_otps_updated_at
  BEFORE UPDATE ON password_reset_otps
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();
