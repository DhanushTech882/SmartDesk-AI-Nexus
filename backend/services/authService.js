/**
 * Authentication & Server-Side Session Service (SQLite/PostgreSQL portable)
 * - Uses bcryptjs for password hashing (cost factor 12).
 * - Uses CSPRNG opaque session tokens (32 bytes hex), stored SHA-256 hashed in DB.
 * - Registration ALWAYS assigns 'employee' role (prevents privilege escalation).
 */
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { query, withTransaction } = require('../db/pool');
const { UnauthorizedError, ConflictError, ValidationError } = require('../utils/errors');

const BCRYPT_ROUNDS = Number(process.env.BCRYPT_ROUNDS || 12);
const SESSION_TTL_HOURS = Number(process.env.SESSION_TTL_HOURS || 24);
const SESSION_COOKIE_NAME = process.env.SESSION_COOKIE_NAME || 'sd_session';

function hashToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken)).digest('hex');
}

function generateSessionToken() {
  return crypto.randomBytes(32).toString('hex');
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
    email: row.email,
    fullName: row.full_name,
    name: row.full_name,
    department: row.department,
    employeeCode: row.employee_code || null,
    role: row.role_name || row.role,
    isActive: Boolean(row.is_active),
    createdAt: row.created_at
  };
}

async function registerUser({ email, password, fullName, department = 'General', employeeCode = null }) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!normalizedEmail || !password || !fullName?.trim()) {
    throw new ValidationError('Email, password, and full name are required.');
  }
  if (password.length < 8) {
    throw new ValidationError('Password must be at least 8 characters long.');
  }

  const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
  const nowIso = new Date().toISOString();
  const userId = crypto.randomUUID();

  return withTransaction(async (client) => {
    const existing = await client.query('SELECT id FROM users WHERE LOWER(email) = $1', [normalizedEmail]);
    if (existing.rowCount > 0) {
      throw new ConflictError('An account with this email address already exists.');
    }

    // ALWAYS assign 'employee' on public self-registration
    const roleRes = await client.query("SELECT id, name FROM roles WHERE name = 'employee'");
    if (roleRes.rowCount === 0) {
      throw new Error('RBAC roles are not seeded. Run database migrations first.');
    }
    const employeeRole = roleRes.rows[0];

    const userRes = await client.query(
      `INSERT INTO users (id, email, password_hash, full_name, department, employee_code, role_id, is_active, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, $8, $8)
       RETURNING id, email, full_name, department, employee_code, is_active, created_at`,
      [userId, normalizedEmail, passwordHash, fullName.trim(), department.trim() || 'General', employeeCode || null, employeeRole.id, nowIso]
    );
    return sanitizeUser({ ...userRes.rows[0], role_name: employeeRole.name });
  });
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
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!normalizedEmail || !password) {
    throw new UnauthorizedError('Invalid email or password.');
  }

  const res = await query(
    `SELECT u.id, u.email, u.password_hash, u.full_name, u.department, u.employee_code,
            u.is_active, u.created_at, r.name AS role_name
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
  if (!userRow.is_active) {
    throw new UnauthorizedError('This account has been deactivated.');
  }

  const valid = await bcrypt.compare(password, userRow.password_hash);
  if (!valid) {
    throw new UnauthorizedError('Invalid email or password.');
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
            u.id, u.email, u.full_name, u.department, u.employee_code,
            u.is_active, u.created_at, r.name AS role_name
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
    : (String(employeeCode).trim() || null);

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
     RETURNING id, email, full_name, department, employee_code, role_id, is_active, created_at`,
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

module.exports = {
  SESSION_COOKIE_NAME,
  SESSION_TTL_HOURS,
  buildCookieOptions,
  registerUser,
  loginUser,
  createSession,
  verifySessionToken,
  revokeSessionToken,
  updateUserProfile,
  cleanupExpiredSessions,
  sanitizeUser,
  hashToken
};
