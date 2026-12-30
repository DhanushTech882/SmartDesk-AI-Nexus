/**
 * Admin User & Role Management Routes (Admin ONLY).
 *
 * Security guarantees:
 * - Strictly protected by requireAuth + requireRole('admin').
 * - Explicit column projection — NEVER returns password_hash, tokens, or sessions.
 * - Allows only canonical roles: 'employee', 'agent', 'admin'.
 * - Prevents demoting or deactivating the last active admin (atomic DB check).
 * - Prevents an admin from deactivating their own account.
 * - Immediately revokes active sessions upon account deactivation.
 * - Records append-only audit logs for role and account status changes.
 */
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const express = require('express');
const { z } = require('zod');
const { ROLES, AGENT_DEPARTMENTS } = require('../constants/itsm');
const { query, withTransaction } = require('../db/pool');
const { requireAuth, requireRole } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { asyncHandler } = require('../middleware/errorHandler');
const { recordAuditLog } = require('../db/repositories/auditRepo');
const { validateStrongPassword } = require('../services/authService');
const { getSmtpConfigStatus } = require('../services/emailService');
const { NotFoundError, ConflictError, ValidationError } = require('../utils/errors');

const router = express.Router();

const BCRYPT_ROUNDS = Number(process.env.BCRYPT_ROUNDS || 12);
const EMPLOYEE_CODE_REGEX = /^EMP-\d{3,6}$/i;

const userIdParamSchema = z.object({
  id: z.string().uuid('Invalid user UUID.')
});

const createAgentSchema = z.object({
  fullName: z.string().trim().min(2, 'Full name must be at least 2 characters.').max(120),
  email: z.string().trim().email('Please enter a valid email address.').max(254),
  employeeCode: z.string().trim().min(1, 'Employee code is required.').max(40),
  department: z.enum(AGENT_DEPARTMENTS, {
    errorMap: () => ({ message: `Department must be one of: ${AGENT_DEPARTMENTS.join(', ')}.` })
  }),
  role: z.literal('agent', {
    errorMap: () => ({ message: 'Only "agent" accounts can be created via this endpoint.' })
  }).optional().default('agent'),
  password: z.string().min(8, 'Password must be at least 8 characters.').max(128),
  confirmPassword: z.string().min(1, 'Please confirm the password.').max(128)
});

const updateRoleSchema = z.object({
  role: z.enum(ROLES, {
    errorMap: () => ({ message: `Role must be one of: ${ROLES.join(', ')}.` })
  })
});

const updateStatusSchema = z.object({
  isActive: z.boolean({ required_error: 'isActive boolean is required.' })
});

function sanitizeAdminUserRow(row) {
  return {
    id: row.id,
    email: row.email,
    fullName: row.full_name,
    name: row.full_name,
    department: row.department,
    employeeCode: row.employee_code || null,
    role: row.role_name,
    isActive: Boolean(row.is_active),
    lastLoginAt: row.last_login_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

async function countActiveAdmins(client) {
  const res = await client.query(
    `SELECT u.id, u.is_active
     FROM users u
     INNER JOIN roles r ON r.id = u.role_id
     WHERE r.name = 'admin'`
  );
  return res.rows.filter((r) => Boolean(r.is_active)).length;
}

// List users with safe projection, search, role & status filters, and summary counts
router.get(
  '/',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    const { search, role, status, limit = 100, offset = 0 } = req.query;

    const clauses = [];
    const params = [];

    if (role && role !== 'All') {
      const normalizedRole = String(role).trim().toLowerCase();
      if (ROLES.includes(normalizedRole)) {
        params.push(normalizedRole);
        clauses.push(`r.name = $${params.length}`);
      }
    }

    if (status && status !== 'All') {
      const normalizedStatus = String(status).trim().toLowerCase();
      if (normalizedStatus === 'active') {
        clauses.push('u.is_active = TRUE');
      } else if (normalizedStatus === 'inactive') {
        clauses.push('u.is_active = FALSE');
      }
    }

    if (search && String(search).trim()) {
      const q = `%${String(search).trim().toLowerCase()}%`;
      params.push(q);
      const idx = params.length;
      clauses.push(
        `(LOWER(u.full_name) LIKE $${idx} OR LOWER(u.email) LIKE $${idx} OR LOWER(COALESCE(u.department, '')) LIKE $${idx} OR LOWER(COALESCE(u.employee_code, '')) LIKE $${idx})`
      );
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const countParams = params.slice();
    const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 200);
    const safeOffset = Math.max(Number(offset) || 0, 0);

    params.push(safeLimit);
    const limitIdx = params.length;
    params.push(safeOffset);
    const offsetIdx = params.length;

    const [rowsRes, countRes, summaryRes] = await Promise.all([
      query(
        `SELECT u.id, u.email, u.full_name, u.department, u.employee_code,
                u.is_active, u.last_login_at, u.created_at, u.updated_at,
                r.name AS role_name
         FROM users u
         INNER JOIN roles r ON r.id = u.role_id
         ${whereSql}
         ORDER BY u.created_at DESC
         LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        params
      ),
      query(
        `SELECT COUNT(*) AS total
         FROM users u
         INNER JOIN roles r ON r.id = u.role_id
         ${whereSql}`,
        countParams
      ),
      query(
        `SELECT r.name AS role_name, u.is_active
         FROM users u
         INNER JOIN roles r ON r.id = u.role_id`
      )
    ]);

    const summary = {
      total: summaryRes.rows.length,
      active: 0,
      inactive: 0,
      admins: 0,
      activeAdmins: 0,
      agents: 0,
      employees: 0
    };
    for (const r of summaryRes.rows) {
      const active = Boolean(r.is_active);
      if (active) summary.active += 1;
      else summary.inactive += 1;
      if (r.role_name === 'admin') {
        summary.admins += 1;
        if (active) summary.activeAdmins += 1;
      } else if (r.role_name === 'agent') {
        summary.agents += 1;
      } else if (r.role_name === 'employee') {
        summary.employees += 1;
      }
    }

    return res.status(200).json({
      success: true,
      users: rowsRes.rows.map(sanitizeAdminUserRow),
      total: Number(countRes.rows[0]?.total || 0),
      summary,
      agentDepartments: AGENT_DEPARTMENTS,
      emailDeliveryConfigured: getSmtpConfigStatus().configured
    });
  })
);

// Create a new IT Support Agent account (Admin ONLY; role strictly locked to 'agent')
router.post(
  '/',
  requireAuth,
  requireRole('admin'),
  validate(createAgentSchema),
  asyncHandler(async (req, res) => {
    const fullName = req.body.fullName.trim();
    const email = req.body.email.trim().toLowerCase();
    const employeeCode = req.body.employeeCode.trim().toUpperCase();
    const department = req.body.department;
    const password = req.body.password;
    const confirmPassword = req.body.confirmPassword;

    const fieldErrors = {};
    if (!EMPLOYEE_CODE_REGEX.test(employeeCode)) {
      fieldErrors.employeeCode = 'Employee code must match format EMP-123 to EMP-123456 (3–6 digits).';
    }
    const pwdError = validateStrongPassword(password);
    if (pwdError) {
      fieldErrors.password = pwdError;
    }
    if (confirmPassword !== password) {
      fieldErrors.confirmPassword = 'Passwords do not match.';
    }
    if (Object.keys(fieldErrors).length > 0) {
      throw new ValidationError(Object.values(fieldErrors)[0], { fields: fieldErrors });
    }

    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);

    let createdUser;
    try {
      createdUser = await withTransaction(async (client) => {
        const dupEmail = await client.query(
          'SELECT id FROM users WHERE LOWER(email) = $1',
          [email]
        );
        if (dupEmail.rowCount > 0) {
          throw new ConflictError('An account with this email address already exists.', { field: 'email' });
        }

        const dupCode = await client.query(
          'SELECT id FROM users WHERE UPPER(employee_code) = $1',
          [employeeCode]
        );
        if (dupCode.rowCount > 0) {
          throw new ConflictError('An account with this employee code already exists.', { field: 'employeeCode' });
        }

        const roleRes = await client.query('SELECT id, name FROM roles WHERE name = $1', ['agent']);
        if (roleRes.rowCount === 0) {
          throw new Error('Role "agent" is not seeded in the database.');
        }

        const userId = crypto.randomUUID();
        const nowIso = new Date().toISOString();

        // Uses core portable columns from migration 001 (works on SQLite pre/post-003 and PostgreSQL 004)
        await client.query(
          `INSERT INTO users (
             id, email, password_hash, full_name, department, employee_code,
             role_id, is_active, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, $8, $8)`,
          [userId, email, passwordHash, fullName, department, employeeCode, roleRes.rows[0].id, nowIso]
        );

        await recordAuditLog(
          {
            action: 'AGENT_ACCOUNT_CREATED',
            actorId: req.user.id,
            actorLabel: req.user.fullName,
            requestId: req.requestId,
            details: `Created Agent account for ${fullName} (${employeeCode}) in department "${department}".`,
            metadata: {
              targetUserId: userId,
              role: 'agent',
              department,
              employeeCode,
              activationMode: 'admin_provisioned'
            }
          },
          client
        );

        const refreshed = await client.query(
          `SELECT u.id, u.email, u.full_name, u.department, u.employee_code,
                  u.is_active, u.last_login_at, u.created_at, u.updated_at,
                  r.name AS role_name
           FROM users u
           INNER JOIN roles r ON r.id = u.role_id
           WHERE u.id = $1`,
          [userId]
        );
        return sanitizeAdminUserRow(refreshed.rows[0]);
      });
    } catch (err) {
      if (err?.code === '23505' || /unique constraint failed/i.test(String(err?.message || ''))) {
        throw new ConflictError('An account with this email address or employee code already exists.');
      }
      throw err;
    }

    return res.status(201).json({
      success: true,
      message: `Agent account created for ${createdUser.fullName} (${createdUser.department}).`,
      activationMode: 'admin_provisioned',
      emailNotificationSent: false,
      user: createdUser
    });
  })
);

// Update user role (Admin only; prevents demoting the last active admin)
router.patch(
  '/:id/role',
  requireAuth,
  requireRole('admin'),
  validate(userIdParamSchema, 'params'),
  validate(updateRoleSchema),
  asyncHandler(async (req, res) => {
    const targetUserId = req.params.id;
    const nextRole = req.body.role;

    const updatedUser = await withTransaction(async (client) => {
      const existingRes = await client.query(
        `SELECT u.id, u.email, u.full_name, u.department, u.employee_code,
                u.is_active, u.last_login_at, u.created_at, u.updated_at,
                r.name AS role_name
         FROM users u
         INNER JOIN roles r ON r.id = u.role_id
         WHERE u.id = $1`,
        [targetUserId]
      );
      if (existingRes.rowCount === 0) {
        throw new NotFoundError('User not found.');
      }

      const current = existingRes.rows[0];
      if (current.role_name === nextRole) {
        return { user: sanitizeAdminUserRow(current), changed: false };
      }

      if (current.role_name === 'admin' && Boolean(current.is_active) && nextRole !== 'admin') {
        const activeAdmins = await countActiveAdmins(client);
        if (activeAdmins <= 1) {
          throw new ConflictError('Cannot demote the last active administrator.');
        }
      }

      const roleRes = await client.query('SELECT id, name FROM roles WHERE name = $1', [nextRole]);
      if (roleRes.rowCount === 0) {
        throw new Error(`Role "${nextRole}" is not seeded.`);
      }

      const nowIso = new Date().toISOString();
      await client.query(
        'UPDATE users SET role_id = $1, updated_at = $2 WHERE id = $3',
        [roleRes.rows[0].id, nowIso, targetUserId]
      );

      await recordAuditLog(
        {
          action: 'USER_ROLE_UPDATED',
          actorId: req.user.id,
          actorLabel: req.user.fullName,
          requestId: req.requestId,
          details: `Updated role for ${current.full_name} from "${current.role_name}" to "${nextRole}".`,
          metadata: {
            targetUserId: current.id,
            previousRole: current.role_name,
            newRole: nextRole
          }
        },
        client
      );

      const refreshed = await client.query(
        `SELECT u.id, u.email, u.full_name, u.department, u.employee_code,
                u.is_active, u.last_login_at, u.created_at, u.updated_at,
                r.name AS role_name
         FROM users u
         INNER JOIN roles r ON r.id = u.role_id
         WHERE u.id = $1`,
        [targetUserId]
      );
      return { user: sanitizeAdminUserRow(refreshed.rows[0]), changed: true };
    });

    return res.status(200).json({
      success: true,
      changed: updatedUser.changed,
      message: updatedUser.changed
        ? `Role updated to "${updatedUser.user.role}".`
        : `User already has role "${updatedUser.user.role}".`,
      user: updatedUser.user
    });
  })
);

// Activate or deactivate user account (Admin only; revokes sessions on deactivation)
router.patch(
  '/:id/status',
  requireAuth,
  requireRole('admin'),
  validate(userIdParamSchema, 'params'),
  validate(updateStatusSchema),
  asyncHandler(async (req, res) => {
    const targetUserId = req.params.id;
    const nextActive = req.body.isActive;

    const result = await withTransaction(async (client) => {
      const existingRes = await client.query(
        `SELECT u.id, u.email, u.full_name, u.department, u.employee_code,
                u.is_active, u.last_login_at, u.created_at, u.updated_at,
                r.name AS role_name
         FROM users u
         INNER JOIN roles r ON r.id = u.role_id
         WHERE u.id = $1`,
        [targetUserId]
      );
      if (existingRes.rowCount === 0) {
        throw new NotFoundError('User not found.');
      }

      const current = existingRes.rows[0];
      const prevActive = Boolean(current.is_active);
      if (prevActive === nextActive) {
        return { user: sanitizeAdminUserRow(current), changed: false, sessionsRevoked: 0 };
      }

      if (!nextActive && current.id === req.user.id) {
        throw new ConflictError('You cannot deactivate your own account.');
      }

      if (!nextActive && current.role_name === 'admin' && prevActive) {
        const activeAdmins = await countActiveAdmins(client);
        if (activeAdmins <= 1) {
          throw new ConflictError('Cannot deactivate the last active administrator.');
        }
      }

      const nowIso = new Date().toISOString();
      await client.query(
        'UPDATE users SET is_active = $1, updated_at = $2 WHERE id = $3',
        [nextActive, nowIso, targetUserId]
      );

      let sessionsRevoked = 0;
      if (!nextActive) {
        const revokeRes = await client.query(
          'UPDATE sessions SET revoked_at = $1, updated_at = $1 WHERE user_id = $2 AND revoked_at IS NULL',
          [nowIso, targetUserId]
        );
        sessionsRevoked = Number(revokeRes.rowCount || 0);
      }

      await recordAuditLog(
        {
          action: 'USER_STATUS_UPDATED',
          actorId: req.user.id,
          actorLabel: req.user.fullName,
          requestId: req.requestId,
          details: `${nextActive ? 'Activated' : 'Deactivated'} account for ${current.full_name}${!nextActive ? ` (revoked ${sessionsRevoked} active session(s))` : ''}.`,
          metadata: {
            targetUserId: current.id,
            previousActive: prevActive,
            newActive: nextActive,
            sessionsRevoked
          }
        },
        client
      );

      const refreshed = await client.query(
        `SELECT u.id, u.email, u.full_name, u.department, u.employee_code,
                u.is_active, u.last_login_at, u.created_at, u.updated_at,
                r.name AS role_name
         FROM users u
         INNER JOIN roles r ON r.id = u.role_id
         WHERE u.id = $1`,
        [targetUserId]
      );
      return { user: sanitizeAdminUserRow(refreshed.rows[0]), changed: true, sessionsRevoked };
    });

    return res.status(200).json({
      success: true,
      changed: result.changed,
      sessionsRevoked: result.sessionsRevoked,
      message: result.changed
        ? `Account ${result.user.isActive ? 'activated' : 'deactivated'} successfully.`
        : `Account is already ${result.user.isActive ? 'active' : 'inactive'}.`,
      user: result.user
    });
  })
);

module.exports = router;
