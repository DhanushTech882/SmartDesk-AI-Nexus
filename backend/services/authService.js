/**
 * Authentication, Secure Registration (Email OTP), & Server-Side Session Service
 * (SQLite/PostgreSQL portable)
 * - Uses bcryptjs for password hashing (cost factor 12).
 * - Uses CSPRNG opaque session tokens (32 bytes hex), stored SHA-256 hashed in DB.
 * - Public registration stores pending sign-ups outside `users` until 6-digit OTP is verified.
 * - OTPs are CSPRNG 6-digit, HMAC-SHA256 hashed with per-row salt, 5-min TTL, single-use,
 *   5 max attempts, 60s resend cooldown, and 3 max resends.
 * - Registration ALWAYS assigns 'employee' role (prevents privilege escalation).
 */
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { getDbClient, query, withTransaction } = require('../db/pool');
const { EMPLOYEE_DEPARTMENTS } = require('../constants/itsm');
const {
  assertEmailDeliveryConfigured,
  sendVerificationOtpEmail,
  sendPasswordResetOtpEmail,
  sendPasswordResetConfirmationEmail
} = require('./emailService');
const { recordAuditLog } = require('../db/repositories/auditRepo');
const {
  UnauthorizedError,
  ConflictError,
  ValidationError,
  RateLimitError
} = require('../utils/errors');

const BCRYPT_ROUNDS = Number(process.env.BCRYPT_ROUNDS || 12);
const SESSION_TTL_HOURS = Number(process.env.SESSION_TTL_HOURS || 24);
const SESSION_COOKIE_NAME = process.env.SESSION_COOKIE_NAME || 'sd_session';

const OTP_LENGTH = 6;
const OTP_EXPIRY_MINUTES = 5;
const OTP_MAX_ATTEMPTS = 5;
const OTP_RESEND_COOLDOWN_SECONDS = 60;
const OTP_MAX_RESENDS = 3;

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const USERNAME_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{2,31}$/;
const EMPLOYEE_CODE_REGEX = /^EMP-\d{3,6}$/i;
const OTP_REGEX = /^\d{6}$/;

function hashToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken)).digest('hex');
}

function generateSessionToken() {
  return crypto.randomBytes(32).toString('hex');
}

function generateOtpCode() {
  return String(crypto.randomInt(0, 10 ** OTP_LENGTH)).padStart(OTP_LENGTH, '0');
}

function hashOtp(otp, salt) {
  return crypto.createHmac('sha256', String(salt)).update(String(otp)).digest('hex');
}

function timingSafeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function buildCookieOptions() {
  const isProd = process.env.NODE_ENV === 'production';
  const secureCookie = process.env.COOKIE_SECURE !== undefined
    ? process.env.COOKIE_SECURE === 'true'
    : isProd;
  const sameSite = (process.env.COOKIE_SAMESITE || 'lax').toLowerCase();
  return {
    httpOnly: true,
    secure: secureCookie,
    sameSite: ['lax', 'strict', 'none'].includes(sameSite) ? sameSite : 'lax',
    path: '/',
    maxAge: SESSION_TTL_HOURS * 3600 * 1000
  };
}

function sanitizeUser(row) {
  return {
    id: row.id,
    username: row.username || null,
    email: row.email,
    fullName: row.full_name,
    name: row.full_name,
    department: row.department,
    employeeCode: row.employee_code || null,
    role: row.role_name || row.role,
    isActive: Boolean(row.is_active),
    emailVerified: row.email_verified === undefined ? true : Boolean(row.email_verified),
    emailVerifiedAt: row.email_verified_at || null,
    createdAt: row.created_at
  };
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function normalizeUsername(username) {
  return String(username || '').trim();
}

function normalizeEmployeeCode(code) {
  return String(code || '').trim().toUpperCase();
}

function validateStrongPassword(password) {
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
    return 'Password must be between 8 and 128 characters.';
  }
  if (!/[A-Z]/.test(password)) return 'Password must include at least one uppercase letter.';
  if (!/[a-z]/.test(password)) return 'Password must include at least one lowercase letter.';
  if (!/[0-9]/.test(password)) return 'Password must include at least one number.';
  if (!/[^A-Za-z0-9]/.test(password)) return 'Password must include at least one special character.';
  return null;
}

function validateRegistrationInput(input = {}) {
  const fullName = typeof input.fullName === 'string' ? input.fullName.trim() : '';
  const username = normalizeUsername(input.username);
  const email = normalizeEmail(input.email);
  const department = typeof input.department === 'string' ? input.department.trim() : '';
  const employeeCode = normalizeEmployeeCode(input.employeeCode);
  const password = typeof input.password === 'string' ? input.password : '';
  const confirmPassword = typeof input.confirmPassword === 'string' ? input.confirmPassword : '';

  const fieldErrors = {};

  if (fullName.length < 2 || fullName.length > 120) {
    fieldErrors.fullName = 'Full name must be between 2 and 120 characters.';
  }
  if (!USERNAME_REGEX.test(username)) {
    fieldErrors.username = 'Username must be 3–32 characters (letters, numbers, ".", "_", or "-") and start with a letter or number.';
  }
  if (!email || email.length > 254 || !EMAIL_REGEX.test(email)) {
    fieldErrors.email = 'Please enter a valid email address.';
  }
  if (!department || !EMPLOYEE_DEPARTMENTS.includes(department)) {
    fieldErrors.department = 'Please select a valid department from the approved list.';
  }
  if (!employeeCode || !EMPLOYEE_CODE_REGEX.test(employeeCode)) {
    fieldErrors.employeeCode = 'Employee ID must match format EMP-123 to EMP-123456 (3–6 digits).';
  }
  const pwdError = validateStrongPassword(password);
  if (pwdError) {
    fieldErrors.password = pwdError;
  }
  if (confirmPassword !== password) {
    fieldErrors.confirmPassword = 'Passwords do not match.';
  }

  if (Object.keys(fieldErrors).length > 0) {
    const firstMsg = Object.values(fieldErrors)[0];
    throw new ValidationError(firstMsg, { fields: fieldErrors });
  }

  return {
    fullName,
    username,
    usernameNorm: username.toLowerCase(),
    email,
    emailNorm: email,
    department,
    employeeCode,
    employeeCodeNorm: employeeCode,
    password
  };
}

function mapDuplicateConstraintError(err) {
  const code = err?.code || '';
  const msg = String(err?.message || '').toLowerCase();
  const detail = String(err?.detail || '').toLowerCase();
  const constraint = String(err?.constraint || '').toLowerCase();
  const combined = `${msg} ${detail} ${constraint}`;

  const isUnique =
    code === '23505' ||
    code === 'SQLITE_CONSTRAINT_UNIQUE' ||
    code === 'SQLITE_CONSTRAINT' ||
    combined.includes('unique constraint') ||
    combined.includes('duplicate key');

  if (!isUnique) return null;

  if (combined.includes('username')) {
    return new ConflictError('This username is already taken.', { field: 'username' });
  }
  if (combined.includes('employee_code')) {
    return new ConflictError('This Employee ID is already registered.', { field: 'employeeCode' });
  }
  if (combined.includes('email')) {
    return new ConflictError('An account with this email address already exists.', { field: 'email' });
  }
  return new ConflictError('An account with one of these details already exists.');
}

async function checkRegistrationDuplicates(client, { usernameNorm, emailNorm, employeeCodeNorm }) {
  const userEmail = await client.query('SELECT id FROM users WHERE LOWER(email) = $1', [emailNorm]);
  if (userEmail.rowCount > 0) {
    throw new ConflictError('An account with this email address already exists.', { field: 'email' });
  }

  const userName = await client.query('SELECT id FROM users WHERE username IS NOT NULL AND LOWER(username) = $1', [usernameNorm]);
  if (userName.rowCount > 0) {
    throw new ConflictError('This username is already taken.', { field: 'username' });
  }

  const userCode = await client.query(
    'SELECT id FROM users WHERE employee_code IS NOT NULL AND UPPER(employee_code) = $1',
    [employeeCodeNorm]
  );
  if (userCode.rowCount > 0) {
    throw new ConflictError('This Employee ID is already registered.', { field: 'employeeCode' });
  }

  const pendingEmail = await client.query('SELECT id FROM pending_registrations WHERE email_norm = $1', [emailNorm]);
  if (pendingEmail.rowCount > 0) {
    throw new ConflictError('A verification request for this email is already pending. Please verify or resend the code.', { field: 'email' });
  }

  const pendingName = await client.query('SELECT id FROM pending_registrations WHERE username_norm = $1', [usernameNorm]);
  if (pendingName.rowCount > 0) {
    throw new ConflictError('This username is currently reserved by a pending registration.', { field: 'username' });
  }

  const pendingCode = await client.query('SELECT id FROM pending_registrations WHERE employee_code_norm = $1', [employeeCodeNorm]);
  if (pendingCode.rowCount > 0) {
    throw new ConflictError('This Employee ID is currently reserved by a pending registration.', { field: 'employeeCode' });
  }
}

/**
 * Step 1 of public self-registration:
 * Validates all 7 fields, prevents duplicates (race-safe), stores pending registration
 * with salted HMAC-SHA256 OTP hash, and sends 6-digit OTP email.
 * Does NOT create an active `users` record or session until OTP is verified.
 */
async function requestRegistrationOtp(input) {
  const validated = validateRegistrationInput(input);

  // Fail fast with 503 if email delivery is not configured (never fake success)
  assertEmailDeliveryConfigured();

  const passwordHash = await bcrypt.hash(validated.password, BCRYPT_ROUNDS);
  const otp = generateOtpCode();
  const otpSalt = crypto.randomBytes(32).toString('hex');
  const otpHash = hashOtp(otp, otpSalt);
  const pendingId = crypto.randomUUID();
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAtIso = new Date(nowMs + OTP_EXPIRY_MINUTES * 60 * 1000).toISOString();

  try {
    await withTransaction(async (client) => {
      // Purge expired pending registrations before checking uniqueness
      await client.query('DELETE FROM pending_registrations WHERE otp_expires_at <= $1', [nowIso]);

      await checkRegistrationDuplicates(client, validated);

      await client.query(
        `INSERT INTO pending_registrations (
           id, full_name, username, username_norm, email, email_norm,
           department, employee_code, employee_code_norm, password_hash,
           otp_hash, otp_salt, otp_expires_at, attempts, max_attempts,
           resend_count, max_resends, last_sent_at, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8, $9, $10,
           $11, $12, $13, 0, $14,
           0, $15, $16, $16, $16
         )`,
        [
          pendingId,
          validated.fullName,
          validated.username,
          validated.usernameNorm,
          validated.email,
          validated.emailNorm,
          validated.department,
          validated.employeeCode,
          validated.employeeCodeNorm,
          passwordHash,
          otpHash,
          otpSalt,
          expiresAtIso,
          OTP_MAX_ATTEMPTS,
          OTP_MAX_RESENDS,
          nowIso
        ]
      );
    });
  } catch (err) {
    const mapped = mapDuplicateConstraintError(err);
    if (mapped) throw mapped;
    throw err;
  }

  try {
    await sendVerificationOtpEmail({
      to: validated.email,
      fullName: validated.fullName,
      otp,
      expiresMinutes: OTP_EXPIRY_MINUTES
    });
  } catch (emailErr) {
    // Clean up pending registration so user is not locked out after a failed email send
    await query('DELETE FROM pending_registrations WHERE id = $1', [pendingId]).catch(() => {});
    throw emailErr;
  }

  return {
    requiresVerification: true,
    email: validated.email,
    expiresInSeconds: OTP_EXPIRY_MINUTES * 60,
    resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
    maxResends: OTP_MAX_RESENDS
  };
}

/**
 * Step 2 of public self-registration:
 * Verifies 6-digit OTP safely with constant-time hash comparison.
 * Increments attempt counter atomically on failure (commits BEFORE throwing).
 * Creates verified active `employee` user ONLY on valid single-use OTP.
 */
async function verifyRegistrationOtp({ email, otp }) {
  const emailNorm = normalizeEmail(email);
  const cleanOtp = String(otp || '').trim();

  if (!emailNorm || !EMAIL_REGEX.test(emailNorm)) {
    throw new ValidationError('Please provide a valid email address.', { fields: { email: 'Invalid email address.' } });
  }
  if (!OTP_REGEX.test(cleanOtp)) {
    throw new ValidationError('Verification code must be exactly 6 digits.', { fields: { otp: 'Enter a 6-digit code.' } });
  }

  let outcome;
  try {
    outcome = await withTransaction(async (client) => {
      const res = await client.query(
        'SELECT * FROM pending_registrations WHERE email_norm = $1',
        [emailNorm]
      );

      if (res.rowCount === 0) {
        return { status: 'not_found' };
      }

      const pending = res.rows[0];
      const nowIso = new Date().toISOString();

      if (new Date(pending.otp_expires_at).getTime() <= Date.now()) {
        await client.query('DELETE FROM pending_registrations WHERE id = $1', [pending.id]);
        return { status: 'expired' };
      }

      if (Number(pending.attempts) >= Number(pending.max_attempts)) {
        return { status: 'attempts_exceeded' };
      }

      const candidateHash = hashOtp(cleanOtp, pending.otp_salt);
      const isMatch = timingSafeHexEqual(candidateHash, pending.otp_hash);

      if (!isMatch) {
        const nextAttempts = Number(pending.attempts) + 1;
        await client.query(
          'UPDATE pending_registrations SET attempts = $1, updated_at = $2 WHERE id = $3',
          [nextAttempts, nowIso, pending.id]
        );
        const remaining = Math.max(0, Number(pending.max_attempts) - nextAttempts);
        return {
          status: remaining === 0 ? 'attempts_exceeded' : 'invalid_otp',
          remainingAttempts: remaining
        };
      }

      // Final race-safe duplicate check against `users`
      const dupEmail = await client.query('SELECT id FROM users WHERE LOWER(email) = $1', [pending.email_norm]);
      if (dupEmail.rowCount > 0) {
        await client.query('DELETE FROM pending_registrations WHERE id = $1', [pending.id]);
        throw new ConflictError('An account with this email address already exists.', { field: 'email' });
      }
      const dupName = await client.query(
        'SELECT id FROM users WHERE username IS NOT NULL AND LOWER(username) = $1',
        [pending.username_norm]
      );
      if (dupName.rowCount > 0) {
        await client.query('DELETE FROM pending_registrations WHERE id = $1', [pending.id]);
        throw new ConflictError('This username is already taken.', { field: 'username' });
      }
      const dupCode = await client.query(
        'SELECT id FROM users WHERE employee_code IS NOT NULL AND UPPER(employee_code) = $1',
        [pending.employee_code_norm]
      );
      if (dupCode.rowCount > 0) {
        await client.query('DELETE FROM pending_registrations WHERE id = $1', [pending.id]);
        throw new ConflictError('This Employee ID is already registered.', { field: 'employeeCode' });
      }

      // ALWAYS assign 'employee' role on public self-registration
      const roleRes = await client.query("SELECT id, name FROM roles WHERE name = 'employee'");
      if (roleRes.rowCount === 0) {
        throw new Error('RBAC roles are not seeded. Run database migrations first.');
      }
      const employeeRole = roleRes.rows[0];
      const userId = crypto.randomUUID();

      const insertRes = await client.query(
        `INSERT INTO users (
           id, username, email, password_hash, full_name, department, employee_code,
           role_id, is_active, email_verified, email_verified_at, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE, TRUE, $9, $9, $9)
         RETURNING id, username, email, full_name, department, employee_code, is_active, email_verified, email_verified_at, created_at`,
        [
          userId,
          pending.username,
          pending.email,
          pending.password_hash,
          pending.full_name,
          pending.department,
          pending.employee_code,
          employeeRole.id,
          nowIso
        ]
      );

      // Single-use: delete pending registration atomically
      await client.query('DELETE FROM pending_registrations WHERE id = $1', [pending.id]);

      return {
        status: 'verified',
        user: sanitizeUser({ ...insertRes.rows[0], role_name: employeeRole.name })
      };
    });
  } catch (err) {
    const mapped = mapDuplicateConstraintError(err);
    if (mapped) throw mapped;
    throw err;
  }

  if (outcome.status === 'not_found') {
    throw new ValidationError('Invalid or expired verification code.');
  }
  if (outcome.status === 'expired') {
    throw new ValidationError('Verification code has expired. Please request a new code or register again.');
  }
  if (outcome.status === 'attempts_exceeded') {
    throw new RateLimitError('Maximum verification attempts reached. Please request a new verification code.');
  }
  if (outcome.status === 'invalid_otp') {
    const left = outcome.remainingAttempts;
    throw new ValidationError(
      `Invalid verification code. ${left} attempt${left === 1 ? '' : 's'} remaining.`,
      { remainingAttempts: left }
    );
  }

  return outcome.user;
}

/**
 * Resends a fresh 6-digit OTP for a pending registration.
 * Invalidates previous OTP, resets attempts, enforces 60s cooldown & max resend limit.
 * Uses a neutral response when no pending registration exists (prevents email enumeration).
 */
async function resendRegistrationOtp({ email }) {
  const emailNorm = normalizeEmail(email);
  if (!emailNorm || !EMAIL_REGEX.test(emailNorm)) {
    throw new ValidationError('Please provide a valid email address.', { fields: { email: 'Invalid email address.' } });
  }

  assertEmailDeliveryConfigured();

  const neutralResponse = {
    sent: true,
    message: 'If a pending registration exists for this email address, a new verification code has been sent.',
    expiresInSeconds: OTP_EXPIRY_MINUTES * 60,
    resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS
  };

  const otp = generateOtpCode();
  const otpSalt = crypto.randomBytes(32).toString('hex');
  const otpHash = hashOtp(otp, otpSalt);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAtIso = new Date(nowMs + OTP_EXPIRY_MINUTES * 60 * 1000).toISOString();

  const txResult = await withTransaction(async (client) => {
    const res = await client.query(
      'SELECT * FROM pending_registrations WHERE email_norm = $1',
      [emailNorm]
    );
    if (res.rowCount === 0) {
      return { status: 'not_found' };
    }

    const pending = res.rows[0];
    const lastSentMs = new Date(pending.last_sent_at).getTime();
    const elapsedSec = Math.floor((nowMs - lastSentMs) / 1000);
    if (elapsedSec < OTP_RESEND_COOLDOWN_SECONDS) {
      return {
        status: 'cooldown',
        retryAfterSeconds: Math.max(1, OTP_RESEND_COOLDOWN_SECONDS - elapsedSec)
      };
    }

    if (Number(pending.resend_count) >= Number(pending.max_resends)) {
      return { status: 'limit_reached' };
    }

    const nextResendCount = Number(pending.resend_count) + 1;
    await client.query(
      `UPDATE pending_registrations
       SET otp_hash = $1, otp_salt = $2, otp_expires_at = $3,
           attempts = 0, resend_count = $4, last_sent_at = $5, updated_at = $5
       WHERE id = $6`,
      [otpHash, otpSalt, expiresAtIso, nextResendCount, nowIso, pending.id]
    );

    return {
      status: 'ready',
      pendingId: pending.id,
      email: pending.email,
      fullName: pending.full_name,
      previous: {
        otp_hash: pending.otp_hash,
        otp_salt: pending.otp_salt,
        otp_expires_at: pending.otp_expires_at,
        attempts: pending.attempts,
        resend_count: pending.resend_count,
        last_sent_at: pending.last_sent_at
      }
    };
  });

  if (txResult.status === 'not_found') {
    return neutralResponse;
  }
  if (txResult.status === 'cooldown') {
    throw new RateLimitError(
      `Please wait ${txResult.retryAfterSeconds} second${txResult.retryAfterSeconds === 1 ? '' : 's'} before requesting another code.`
    );
  }
  if (txResult.status === 'limit_reached') {
    throw new RateLimitError('Maximum resend limit reached. Please start a new registration later.');
  }

  try {
    await sendVerificationOtpEmail({
      to: txResult.email,
      fullName: txResult.fullName,
      otp,
      expiresMinutes: OTP_EXPIRY_MINUTES
    });
  } catch (err) {
    // Restore previous OTP state on email delivery failure
    const prev = txResult.previous;
    await query(
      `UPDATE pending_registrations
       SET otp_hash = $1, otp_salt = $2, otp_expires_at = $3,
           attempts = $4, resend_count = $5, last_sent_at = $6, updated_at = $7
       WHERE id = $8`,
      [prev.otp_hash, prev.otp_salt, prev.otp_expires_at, prev.attempts, prev.resend_count, prev.last_sent_at, new Date().toISOString(), txResult.pendingId]
    ).catch(() => {});
    throw err;
  }

  return neutralResponse;
}

/**
 * Internal helper used by trusted server scripts & test fixtures.
 * NOT exposed directly on public HTTP /api/auth/register (which enforces OTP flow).
 */
async function registerUser({ email, password, fullName, department = 'General', employeeCode = null, username = null, emailVerified = true }) {
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail || !password || !fullName?.trim()) {
    throw new ValidationError('Email, password, and full name are required.');
  }
  if (password.length < 8) {
    throw new ValidationError('Password must be at least 8 characters long.');
  }

  const cleanUsername = username ? normalizeUsername(username) : null;
  const cleanCode = employeeCode ? normalizeEmployeeCode(employeeCode) : null;
  const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
  const nowIso = new Date().toISOString();
  const userId = crypto.randomUUID();
  const verifiedBool = Boolean(emailVerified);

  try {
    return await withTransaction(async (client) => {
      const existing = await client.query('SELECT id FROM users WHERE LOWER(email) = $1', [normalizedEmail]);
      if (existing.rowCount > 0) {
        throw new ConflictError('An account with this email address already exists.', { field: 'email' });
      }
      if (cleanUsername) {
        const dupName = await client.query('SELECT id FROM users WHERE username IS NOT NULL AND LOWER(username) = $1', [cleanUsername.toLowerCase()]);
        if (dupName.rowCount > 0) {
          throw new ConflictError('This username is already taken.', { field: 'username' });
        }
      }

      // ALWAYS assign 'employee' on self-registration helper
      const roleRes = await client.query("SELECT id, name FROM roles WHERE name = 'employee'");
      if (roleRes.rowCount === 0) {
        throw new Error('RBAC roles are not seeded. Run database migrations first.');
      }
      const employeeRole = roleRes.rows[0];

      const userRes = await client.query(
        `INSERT INTO users (
           id, username, email, password_hash, full_name, department, employee_code,
           role_id, is_active, email_verified, email_verified_at, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE, $9, $10, $11, $11)
         RETURNING id, username, email, full_name, department, employee_code, is_active, email_verified, email_verified_at, created_at`,
        [
          userId,
          cleanUsername,
          normalizedEmail,
          passwordHash,
          fullName.trim(),
          department.trim() || 'General',
          cleanCode,
          employeeRole.id,
          verifiedBool,
          verifiedBool ? nowIso : null,
          nowIso
        ]
      );
      return sanitizeUser({ ...userRes.rows[0], role_name: employeeRole.name });
    });
  } catch (err) {
    const mapped = mapDuplicateConstraintError(err);
    if (mapped) throw mapped;
    throw err;
  }
}

async function createSession(userId, { ipAddress = null, userAgent = null } = {}) {
  const rawToken = generateSessionToken();
  const tokenHash = hashToken(rawToken);
  const sessionId = crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const expiresAt = new Date(Date.now() + SESSION_TTL_HOURS * 3600 * 1000).toISOString();

  await query(
    `INSERT INTO sessions (id, user_id, token_hash, expires_at, ip_address, user_agent, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $7)`,
    [sessionId, userId, tokenHash, expiresAt, ipAddress, userAgent ? String(userAgent).slice(0, 500) : null, nowIso]
  );

  return { token: rawToken, expiresAt };
}

async function loginUser({ email, password, ipAddress = null, userAgent = null }) {
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail || !password) {
    throw new UnauthorizedError('Invalid email or password.');
  }

  const res = await query(
    `SELECT u.id, u.username, u.email, u.password_hash, u.full_name, u.department, u.employee_code,
            u.is_active, u.email_verified, u.email_verified_at, u.created_at, r.name AS role_name
     FROM users u
     INNER JOIN roles r ON r.id = u.role_id
     WHERE LOWER(u.email) = $1`,
    [normalizedEmail]
  );

  if (res.rowCount === 0) {
    await bcrypt.compare(password, '$2a$12$invalidhashplaceholder00000000000000000000000000000000');
    throw new UnauthorizedError('Invalid email or password.');
  }

  const userRow = res.rows[0];
  const valid = await bcrypt.compare(password, userRow.password_hash);
  if (!valid) {
    throw new UnauthorizedError('Invalid email or password.');
  }
  if (!userRow.is_active) {
    throw new UnauthorizedError('This account has been deactivated.');
  }
  if (!userRow.email_verified) {
    throw new UnauthorizedError('Please verify your email address before signing in.');
  }

  const nowIso = new Date().toISOString();
  await query('UPDATE users SET last_login_at = $1, updated_at = $1 WHERE id = $2', [nowIso, userRow.id]);
  const session = await createSession(userRow.id, { ipAddress, userAgent });
  return { user: sanitizeUser(userRow), session };
}

async function verifySessionToken(rawToken) {
  if (!rawToken || typeof rawToken !== 'string' || rawToken.length < 20) return null;
  const tokenHash = hashToken(rawToken);
  const res = await query(
    `SELECT s.id AS session_id, s.expires_at, s.revoked_at,
            u.id, u.username, u.email, u.full_name, u.department, u.employee_code,
            u.is_active, u.email_verified, u.email_verified_at, u.created_at, r.name AS role_name
     FROM sessions s
     INNER JOIN users u ON u.id = s.user_id
     INNER JOIN roles r ON r.id = u.role_id
     WHERE s.token_hash = $1`,
    [tokenHash]
  );

  if (res.rowCount === 0) return null;
  const row = res.rows[0];
  if (row.revoked_at) return null;
  if (!row.is_active) return null;
  if (!row.email_verified) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) return null;

  return {
    sessionId: row.session_id,
    expiresAt: row.expires_at,
    user: sanitizeUser(row)
  };
}

async function revokeSessionToken(rawToken) {
  if (!rawToken) return false;
  const tokenHash = hashToken(rawToken);
  const nowIso = new Date().toISOString();
  const res = await query(
    'UPDATE sessions SET revoked_at = $1, updated_at = $1 WHERE token_hash = $2 AND revoked_at IS NULL',
    [nowIso, tokenHash]
  );
  return res.rowCount > 0;
}

async function updateUserProfile(userId, { fullName, department, employeeCode }) {
  const cleanName = typeof fullName === 'string' ? fullName.trim() : '';
  const cleanDept = typeof department === 'string' ? department.trim() : '';
  const cleanCode = employeeCode === undefined || employeeCode === null
    ? null
    : (normalizeEmployeeCode(employeeCode) || null);

  if (cleanName.length < 2 || cleanName.length > 120) {
    throw new ValidationError('Full name must be between 2 and 120 characters.');
  }
  if (cleanDept.length < 1 || cleanDept.length > 100) {
    throw new ValidationError('Department must be between 1 and 100 characters.');
  }
  if (cleanCode && cleanCode.length > 40) {
    throw new ValidationError('Employee code must be at most 40 characters.');
  }

  const nowIso = new Date().toISOString();
  const res = await query(
    `UPDATE users
     SET full_name = $1, department = $2, employee_code = $3, updated_at = $4
     WHERE id = $5
     RETURNING id, username, email, full_name, department, employee_code, role_id, is_active, email_verified, email_verified_at, created_at`,
    [cleanName, cleanDept, cleanCode, nowIso, userId]
  );

  if (res.rowCount === 0) {
    throw new UnauthorizedError('Account not found.');
  }

  const roleRes = await query('SELECT name FROM roles WHERE id = $1', [res.rows[0].role_id]);
  return sanitizeUser({ ...res.rows[0], role_name: roleRes.rows[0]?.name || 'employee' });
}

async function cleanupExpiredSessions() {
  const nowIso = new Date().toISOString();
  const revokedCutoff = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
  const res = await query(
    'DELETE FROM sessions WHERE expires_at < $1 OR (revoked_at IS NOT NULL AND revoked_at < $2)',
    [nowIso, revokedCutoff]
  );
  return res.rowCount;
}

const RESET_TOKEN_EXPIRY_MINUTES = 5;
const RESET_TOKEN_REGEX = /^[a-f0-9]{64}$/i;

function neutralResetRequestResponse() {
  return {
    sent: true,
    message: 'If an eligible account exists for this email address, a 6-digit password reset code has been sent.',
    expiresInSeconds: OTP_EXPIRY_MINUTES * 60,
    resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS
  };
}

/**
 * Step 1 of Forgot Password:
 * Generates a salted HMAC-SHA256 6-digit OTP for an active, verified account.
 * ALWAYS returns the same generic response regardless of whether the email exists,
 * is inactive, is unverified, is on cooldown, or hit max resends (zero enumeration).
 */
async function requestPasswordResetOtp({ email }) {
  const emailNorm = normalizeEmail(email);
  if (!emailNorm || emailNorm.length > 254 || !EMAIL_REGEX.test(emailNorm)) {
    throw new ValidationError('Please enter a valid email address.', { fields: { email: 'Invalid email address.' } });
  }

  // Fail fast with 503 before touching DB so SMTP state never leaks account existence
  assertEmailDeliveryConfigured();

  const otp = generateOtpCode();
  const otpSalt = crypto.randomBytes(32).toString('hex');
  const otpHash = hashOtp(otp, otpSalt);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAtIso = new Date(nowMs + OTP_EXPIRY_MINUTES * 60 * 1000).toISOString();
  const forUpdate = getDbClient() === 'postgres' ? ' FOR UPDATE' : '';

  let txResult;
  try {
    txResult = await withTransaction(async (client) => {
      // Purge expired/used records opportunistically
      await client.query(
        'DELETE FROM password_reset_otps WHERE (used_at IS NOT NULL) OR (otp_expires_at <= $1 AND (reset_token_expires_at IS NULL OR reset_token_expires_at <= $1))',
        [nowIso]
      );

      const userRes = await client.query(
        `SELECT id, email, full_name, is_active, email_verified
         FROM users
         WHERE LOWER(email) = $1
         LIMIT 1`,
        [emailNorm]
      );
      if (userRes.rowCount === 0) {
        return { status: 'ignore' };
      }
      const user = userRes.rows[0];
      if (!Boolean(user.is_active) || !Boolean(user.email_verified)) {
        return { status: 'ignore' };
      }

      const existingRes = await client.query(
        `SELECT * FROM password_reset_otps WHERE email_norm = $1${forUpdate}`,
        [emailNorm]
      );

      if (existingRes.rowCount > 0) {
        const existing = existingRes.rows[0];
        const lastSentMs = new Date(existing.last_sent_at).getTime();
        const elapsedSec = Math.floor((nowMs - lastSentMs) / 1000);
        if (elapsedSec < OTP_RESEND_COOLDOWN_SECONDS) {
          return {
            status: 'cooldown',
            retryAfterSeconds: Math.max(1, OTP_RESEND_COOLDOWN_SECONDS - elapsedSec)
          };
        }
        if (Number(existing.resend_count) >= Number(existing.max_resends)) {
          return { status: 'limit_reached' };
        }

        const nextResendCount = Number(existing.resend_count) + 1;
        // Rotate OTP, reset attempts, and clear any prior reset token
        await client.query(
          `UPDATE password_reset_otps
           SET otp_hash = $1, otp_salt = $2, otp_expires_at = $3,
               attempts = 0, resend_count = $4, last_sent_at = $5,
               reset_token_hash = NULL, reset_token_expires_at = NULL,
               verified_at = NULL, used_at = NULL, updated_at = $5
           WHERE id = $6`,
          [otpHash, otpSalt, expiresAtIso, nextResendCount, nowIso, existing.id]
        );
        return {
          status: 'ready',
          mode: 'updated',
          resetId: existing.id,
          email: user.email,
          fullName: user.full_name,
          previous: {
            otp_hash: existing.otp_hash,
            otp_salt: existing.otp_salt,
            otp_expires_at: existing.otp_expires_at,
            attempts: existing.attempts,
            resend_count: existing.resend_count,
            last_sent_at: existing.last_sent_at,
            reset_token_hash: existing.reset_token_hash,
            reset_token_expires_at: existing.reset_token_expires_at,
            verified_at: existing.verified_at,
            used_at: existing.used_at
          }
        };
      }

      const resetId = crypto.randomUUID();
      await client.query(
        `INSERT INTO password_reset_otps (
           id, user_id, email_norm, otp_hash, otp_salt, otp_expires_at,
           attempts, max_attempts, resend_count, max_resends, last_sent_at,
           created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           0, $7, 0, $8, $9,
           $9, $9
         )`,
        [resetId, user.id, emailNorm, otpHash, otpSalt, expiresAtIso, OTP_MAX_ATTEMPTS, OTP_MAX_RESENDS, nowIso]
      );
      return {
        status: 'ready',
        mode: 'inserted',
        resetId,
        email: user.email,
        fullName: user.full_name
      };
    });
  } catch (err) {
    // Concurrent first insert for the same email hits UNIQUE(email_norm) — treat neutrally
    const isUnique = err?.code === '23505' || /unique constraint failed/i.test(String(err?.message || ''));
    if (isUnique) {
      return neutralResetRequestResponse();
    }
    throw err;
  }

  // Return identical generic response for missing/inactive/cooldown/limit states (zero enumeration)
  if (txResult.status !== 'ready') {
    return neutralResetRequestResponse();
  }

  try {
    await sendPasswordResetOtpEmail({
      to: txResult.email,
      fullName: txResult.fullName,
      otp,
      expiresMinutes: OTP_EXPIRY_MINUTES
    });
  } catch (emailErr) {
    // Restore previous state or clean up so user isn't locked out after SMTP failure
    if (txResult.mode === 'inserted') {
      await query('DELETE FROM password_reset_otps WHERE id = $1', [txResult.resetId]).catch(() => {});
    } else if (txResult.previous) {
      const prev = txResult.previous;
      await query(
        `UPDATE password_reset_otps
         SET otp_hash = $1, otp_salt = $2, otp_expires_at = $3,
             attempts = $4, resend_count = $5, last_sent_at = $6,
             reset_token_hash = $7, reset_token_expires_at = $8,
             verified_at = $9, used_at = $10, updated_at = $11
         WHERE id = $12`,
        [
          prev.otp_hash,
          prev.otp_salt,
          prev.otp_expires_at,
          prev.attempts,
          prev.resend_count,
          prev.last_sent_at,
          prev.reset_token_hash,
          prev.reset_token_expires_at,
          prev.verified_at,
          prev.used_at,
          new Date().toISOString(),
          txResult.resetId
        ]
      ).catch(() => {});
    }
    throw emailErr;
  }

  return neutralResetRequestResponse();
}

/**
 * Step 2 of Forgot Password:
 * Verifies 6-digit OTP safely with constant-time HMAC comparison.
 * Immediately invalidates the OTP and issues a single-use opaque reset token
 * (stored SHA-256 hashed with 5-min TTL) so OTPs can never be replayed.
 */
async function verifyPasswordResetOtp({ email, otp }) {
  const emailNorm = normalizeEmail(email);
  const cleanOtp = String(otp || '').trim();

  if (!emailNorm || emailNorm.length > 254 || !EMAIL_REGEX.test(emailNorm)) {
    throw new ValidationError('Please provide a valid email address.', { fields: { email: 'Invalid email address.' } });
  }
  if (!OTP_REGEX.test(cleanOtp)) {
    throw new ValidationError('Verification code must be exactly 6 digits.', { fields: { otp: 'Enter a 6-digit code.' } });
  }

  const rawResetToken = generateSessionToken();
  const resetTokenHash = hashToken(rawResetToken);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const resetExpiresIso = new Date(nowMs + RESET_TOKEN_EXPIRY_MINUTES * 60 * 1000).toISOString();
  const forUpdate = getDbClient() === 'postgres' ? ' FOR UPDATE' : '';

  const outcome = await withTransaction(async (client) => {
    const res = await client.query(
      `SELECT * FROM password_reset_otps WHERE email_norm = $1${forUpdate}`,
      [emailNorm]
    );
    if (res.rowCount === 0) {
      return { status: 'invalid' };
    }

    const row = res.rows[0];
    if (row.used_at || row.verified_at || !row.otp_hash) {
      return { status: 'invalid' };
    }

    if (new Date(row.otp_expires_at).getTime() <= nowMs) {
      await client.query('DELETE FROM password_reset_otps WHERE id = $1', [row.id]);
      return { status: 'expired' };
    }

    if (Number(row.attempts) >= Number(row.max_attempts)) {
      return { status: 'attempts_exceeded' };
    }

    const candidateHash = hashOtp(cleanOtp, row.otp_salt);
    const isMatch = timingSafeHexEqual(candidateHash, row.otp_hash);

    if (!isMatch) {
      const nextAttempts = Number(row.attempts) + 1;
      await client.query(
        'UPDATE password_reset_otps SET attempts = $1, updated_at = $2 WHERE id = $3',
        [nextAttempts, nowIso, row.id]
      );
      const remaining = Math.max(0, Number(row.max_attempts) - nextAttempts);
      return {
        status: remaining === 0 ? 'attempts_exceeded' : 'invalid_otp',
        remainingAttempts: remaining
      };
    }

    // Single-use OTP: clear otp_hash immediately upon issuing hashed reset token
    await client.query(
      `UPDATE password_reset_otps
       SET otp_hash = '', verified_at = $1, reset_token_hash = $2, reset_token_expires_at = $3, updated_at = $1
       WHERE id = $4`,
      [nowIso, resetTokenHash, resetExpiresIso, row.id]
    );

    return { status: 'verified' };
  });

  if (outcome.status === 'invalid') {
    throw new ValidationError('Invalid or expired verification code.');
  }
  if (outcome.status === 'expired') {
    throw new ValidationError('Verification code has expired. Please request a new code.');
  }
  if (outcome.status === 'attempts_exceeded') {
    throw new RateLimitError('Maximum verification attempts reached. Please request a new verification code.');
  }
  if (outcome.status === 'invalid_otp') {
    const left = outcome.remainingAttempts;
    throw new ValidationError(
      `Invalid verification code. ${left} attempt${left === 1 ? '' : 's'} remaining.`,
      { remainingAttempts: left }
    );
  }

  return {
    verified: true,
    resetToken: rawResetToken,
    expiresInSeconds: RESET_TOKEN_EXPIRY_MINUTES * 60
  };
}

/**
 * Step 3 of Forgot Password:
 * Atomically verifies single-use reset token, updates bcrypt password hash,
 * deletes the reset row (immune to replay & concurrent races), revokes ALL
 * active sessions for the user, and writes PASSWORD_RESET_COMPLETED to audit_logs.
 */
async function resetPasswordWithToken({ email, resetToken, newPassword, confirmPassword, requestId = null }) {
  const emailNorm = normalizeEmail(email);
  const rawToken = String(resetToken || '').trim();
  const password = typeof newPassword === 'string' ? newPassword : '';
  const confirm = typeof confirmPassword === 'string' ? confirmPassword : '';

  const fieldErrors = {};
  if (!emailNorm || emailNorm.length > 254 || !EMAIL_REGEX.test(emailNorm)) {
    fieldErrors.email = 'Please provide a valid email address.';
  }
  if (!RESET_TOKEN_REGEX.test(rawToken)) {
    fieldErrors.resetToken = 'Invalid or expired reset session. Please restart password recovery.';
  }
  const pwdError = validateStrongPassword(password);
  if (pwdError) {
    fieldErrors.newPassword = pwdError;
  }
  if (confirm !== password) {
    fieldErrors.confirmPassword = 'Passwords do not match.';
  }
  if (Object.keys(fieldErrors).length > 0) {
    throw new ValidationError(Object.values(fieldErrors)[0], { fields: fieldErrors });
  }

  const candidateTokenHash = hashToken(rawToken);
  const newPasswordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const forUpdate = getDbClient() === 'postgres' ? ' FOR UPDATE' : '';

  const txResult = await withTransaction(async (client) => {
    const res = await client.query(
      `SELECT * FROM password_reset_otps WHERE email_norm = $1${forUpdate}`,
      [emailNorm]
    );
    if (res.rowCount === 0) {
      return { status: 'invalid' };
    }

    const row = res.rows[0];
    if (row.used_at || !row.verified_at || !row.reset_token_hash || !row.reset_token_expires_at) {
      return { status: 'invalid' };
    }
    if (new Date(row.reset_token_expires_at).getTime() <= nowMs) {
      await client.query('DELETE FROM password_reset_otps WHERE id = $1', [row.id]);
      return { status: 'expired' };
    }

    if (!timingSafeHexEqual(candidateTokenHash, row.reset_token_hash)) {
      return { status: 'invalid' };
    }

    const userRes = await client.query(
      'SELECT id, email, full_name, is_active, email_verified FROM users WHERE id = $1',
      [row.user_id]
    );
    if (userRes.rowCount === 0 || !Boolean(userRes.rows[0].is_active) || !Boolean(userRes.rows[0].email_verified)) {
      await client.query('DELETE FROM password_reset_otps WHERE id = $1', [row.id]);
      return { status: 'invalid' };
    }
    const user = userRes.rows[0];

    await client.query(
      'UPDATE users SET password_hash = $1, updated_at = $2 WHERE id = $3',
      [newPasswordHash, nowIso, user.id]
    );

    // Delete reset row atomically so replay or concurrent reset is impossible
    await client.query('DELETE FROM password_reset_otps WHERE id = $1', [row.id]);

    // Revoke ALL active sessions for this user
    const revokeRes = await client.query(
      'UPDATE sessions SET revoked_at = $1, updated_at = $1 WHERE user_id = $2 AND revoked_at IS NULL',
      [nowIso, user.id]
    );
    const sessionsRevoked = Number(revokeRes.rowCount || 0);

    await recordAuditLog(
      {
        action: 'PASSWORD_RESET_COMPLETED',
        actorId: user.id,
        actorLabel: user.full_name,
        requestId,
        details: `Password reset completed via email OTP (revoked ${sessionsRevoked} active session(s)).`,
        metadata: { userId: user.id, sessionsRevoked }
      },
      client
    );

    return {
      status: 'reset',
      email: user.email,
      fullName: user.full_name,
      sessionsRevoked
    };
  });

  if (txResult.status === 'expired') {
    throw new ValidationError('Password reset session has expired. Please request a new verification code.');
  }
  if (txResult.status !== 'reset') {
    throw new ValidationError('Invalid or expired password reset session. Please request a new verification code.');
  }

  // Best-effort security notification email (never fails an already-committed password reset)
  await sendPasswordResetConfirmationEmail({
    to: txResult.email,
    fullName: txResult.fullName
  });

  return {
    reset: true,
    message: 'Password updated successfully. Please sign in with your new password.',
    sessionsRevoked: txResult.sessionsRevoked
  };
}

module.exports = {
  SESSION_COOKIE_NAME,
  SESSION_TTL_HOURS,
  OTP_EXPIRY_MINUTES,
  OTP_MAX_ATTEMPTS,
  OTP_RESEND_COOLDOWN_SECONDS,
  OTP_MAX_RESENDS,
  buildCookieOptions,
  validateRegistrationInput,
  validateStrongPassword,
  requestRegistrationOtp,
  verifyRegistrationOtp,
  resendRegistrationOtp,
  requestPasswordResetOtp,
  verifyPasswordResetOtp,
  resetPasswordWithToken,
  registerUser,
  loginUser,
  createSession,
  verifySessionToken,
  revokeSessionToken,
  updateUserProfile,
  cleanupExpiredSessions,
  sanitizeUser,
  hashToken,
  hashOtp
};
