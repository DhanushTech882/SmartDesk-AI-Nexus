/**
 * Safe, one-time CLI bootstrap for the initial SmartDesk AI administrator account.
 *
 * Security guarantees:
 * - Reads ADMIN_EMAIL, ADMIN_FULL_NAME, and ADMIN_PASSWORD exclusively from environment variables.
 * - NEVER hardcodes credentials or falls back to default passwords.
 * - NEVER prints or logs the password or password hash.
 * - Refuses to run if an active admin user already exists.
 * - Hashes password with bcryptjs using configured BCRYPT_ROUNDS (default: 12).
 * - Resolves the 'admin' role from the existing `roles` table.
 * - Creates user and writes `ADMIN_BOOTSTRAPPED` audit log inside a single transaction.
 * - NEVER invoked automatically during server startup.
 *
 * Usage:
 *   npm run bootstrap:admin
 */
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');

const { ensureInitialized, withTransaction, closePool } = require('./pool');
const { recordAuditLog } = require('./repositories/auditRepo');
const { sanitizeUser } = require('../services/authService');
const { ValidationError, ConflictError } = require('../utils/errors');

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_LENGTH = 128;

function resolveBcryptRounds(env = process.env) {
  const raw = env.BCRYPT_ROUNDS;
  if (raw === undefined || raw === null || String(raw).trim() === '') return 12;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 4 || parsed > 15) {
    throw new ValidationError('BCRYPT_ROUNDS must be an integer between 4 and 15.');
  }
  return parsed;
}

function validateBootstrapEnv(env = process.env) {
  const rawEmail = env.ADMIN_EMAIL;
  const rawFullName = env.ADMIN_FULL_NAME;
  const rawPassword = env.ADMIN_PASSWORD;

  const missing = [];
  if (typeof rawEmail !== 'string' || !rawEmail.trim()) missing.push('ADMIN_EMAIL');
  if (typeof rawFullName !== 'string' || !rawFullName.trim()) missing.push('ADMIN_FULL_NAME');
  if (typeof rawPassword !== 'string' || rawPassword.length === 0) missing.push('ADMIN_PASSWORD');

  if (missing.length > 0) {
    throw new ValidationError(
      `Missing required environment variable(s): ${missing.join(', ')}.`
    );
  }

  const email = rawEmail.trim().toLowerCase();
  if (email.length > 254 || !EMAIL_REGEX.test(email)) {
    throw new ValidationError('ADMIN_EMAIL must be a valid email address.');
  }

  const fullName = rawFullName.trim();
  if (fullName.length < 2 || fullName.length > 120) {
    throw new ValidationError('ADMIN_FULL_NAME must be between 2 and 120 characters.');
  }

  if (rawPassword.length < MIN_PASSWORD_LENGTH || rawPassword.length > MAX_PASSWORD_LENGTH) {
    throw new ValidationError(
      `ADMIN_PASSWORD must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters.`
    );
  }
  if (
    !/[a-z]/.test(rawPassword) ||
    !/[A-Z]/.test(rawPassword) ||
    !/[0-9]/.test(rawPassword) ||
    !/[^A-Za-z0-9]/.test(rawPassword)
  ) {
    throw new ValidationError(
      'ADMIN_PASSWORD must include uppercase, lowercase, numeric, and special characters.'
    );
  }

  const department = typeof env.ADMIN_DEPARTMENT === 'string' && env.ADMIN_DEPARTMENT.trim()
    ? env.ADMIN_DEPARTMENT.trim().slice(0, 100)
    : 'IT Administration';

  return { email, fullName, password: rawPassword, department };
}

async function bootstrapAdmin({ env = process.env } = {}) {
  const { email, fullName, password, department } = validateBootstrapEnv(env);
  const bcryptRounds = resolveBcryptRounds(env);

  await ensureInitialized();

  const passwordHash = await bcrypt.hash(password, bcryptRounds);
  const nowIso = new Date().toISOString();
  const userId = crypto.randomUUID();

  return withTransaction(async (client) => {
    const existingAdmins = await client.query(
      `SELECT u.id, u.is_active
       FROM users u
       INNER JOIN roles r ON r.id = u.role_id
       WHERE r.name = 'admin'`
    );
    const hasActiveAdmin = existingAdmins.rows.some((row) => Boolean(row.is_active));
    if (hasActiveAdmin) {
      throw new ConflictError(
        'An active admin account already exists. Admin bootstrap is permitted only once.'
      );
    }

    const existingEmail = await client.query(
      'SELECT id FROM users WHERE LOWER(email) = $1',
      [email]
    );
    if (existingEmail.rowCount > 0) {
      throw new ConflictError('An account with ADMIN_EMAIL already exists.');
    }

    const roleRes = await client.query("SELECT id, name FROM roles WHERE name = 'admin'");
    if (roleRes.rowCount === 0) {
      throw new Error('RBAC admin role is not seeded. Run database migrations first.');
    }
    const adminRole = roleRes.rows[0];

    const insertRes = await client.query(
      `INSERT INTO users (id, email, password_hash, full_name, department, employee_code, role_id, is_active, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, NULL, $6, TRUE, $7, $7)
       RETURNING id, email, full_name, department, employee_code, is_active, created_at`,
      [userId, email, passwordHash, fullName, department, adminRole.id, nowIso]
    );
    const userRow = insertRes.rows[0];

    await recordAuditLog(
      {
        action: 'ADMIN_BOOTSTRAPPED',
        actorId: userRow.id,
        actorLabel: userRow.full_name,
        details: 'Initial administrator account bootstrapped via CLI.',
        metadata: {
          source: 'bootstrap_cli',
          role: adminRole.name
        }
      },
      client
    );

    return sanitizeUser({ ...userRow, role_name: adminRole.name });
  });
}

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

  (async () => {
    try {
      const admin = await bootstrapAdmin({ env: process.env });
      console.log('First admin account bootstrapped:', JSON.stringify({
        id: admin.id,
        email: admin.email,
        fullName: admin.fullName,
        department: admin.department,
        role: admin.role,
        createdAt: admin.createdAt
      }, null, 2));
    } catch (err) {
      console.error('Admin bootstrap failed:', err.message);
      process.exitCode = 1;
    } finally {
      await closePool();
    }
  })();
}

module.exports = {
  bootstrapAdmin,
  validateBootstrapEnv,
  resolveBcryptRounds
};
