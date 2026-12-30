-- SmartDesk AI Nexus — Password Reset OTP Tokens (SQLite)
-- Migration: 005_password_reset_otps.sql
-- Safe & additive: stores ONLY salted HMAC-SHA256 OTP hashes and SHA-256 reset token hashes.
-- Plaintext OTPs and reset tokens are never persisted.

CREATE TABLE IF NOT EXISTS password_reset_otps (
  id                     TEXT PRIMARY KEY,
  user_id                TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email_norm             TEXT UNIQUE NOT NULL,
  otp_hash               TEXT NOT NULL,
  otp_salt               TEXT NOT NULL,
  otp_expires_at         TEXT NOT NULL,
  attempts               INTEGER NOT NULL DEFAULT 0,
  max_attempts           INTEGER NOT NULL DEFAULT 5,
  resend_count           INTEGER NOT NULL DEFAULT 0,
  max_resends            INTEGER NOT NULL DEFAULT 3,
  last_sent_at           TEXT NOT NULL,
  reset_token_hash       TEXT,
  reset_token_expires_at TEXT,
  verified_at            TEXT,
  used_at                TEXT,
  created_at             TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at             TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_password_reset_expires_at ON password_reset_otps (otp_expires_at);
CREATE INDEX IF NOT EXISTS idx_password_reset_user_id ON password_reset_otps (user_id);
