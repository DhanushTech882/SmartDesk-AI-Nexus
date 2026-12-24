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
const express = require('express');
const { z } = require('zod');
const { ROLES } = require('../constants/itsm');
const { query, withTransaction } = require('../db/pool');
const { requireAuth, requireRole } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { asyncHandler } = require('../middleware/errorHandler');
const { recordAuditLog } = require('../db/repositories/auditRepo');
const { NotFoundError, ConflictError } = require('../utils/errors');

const router = express.Router();

const userIdParamSchema = z.object({
  id: z.string().uuid('Invalid user UUID.')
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
      summary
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
