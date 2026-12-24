/**
 * Strict server-side Authentication & RBAC Middleware.
 *
 * SECURITY GUARANTEES:
 *  - NEVER trusts x-user-role, x-user-id, or substring checks on Authorization headers.
 *  - Reads session token exclusively from HTTP-only cookie OR Authorization: Bearer <token>.
 *  - Verifies token hash, expiration, revocation, and active user role against PostgreSQL.
 */
const { SESSION_COOKIE_NAME, verifySessionToken } = require('../services/authService');
const { UnauthorizedError, ForbiddenError } = require('../utils/errors');

function extractToken(req) {
  if (req.cookies && req.cookies[SESSION_COOKIE_NAME]) {
    return req.cookies[SESSION_COOKIE_NAME];
  }
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    return token || null;
  }
  return null;
}

async function requireAuth(req, res, next) {
  try {
    const token = extractToken(req);
    if (!token) {
      return next(new UnauthorizedError('Authentication required. Please sign in.'));
    }

    const verified = await verifySessionToken(token);
    if (!verified) {
      return next(new UnauthorizedError('Session is invalid or has expired. Please sign in again.'));
    }

    req.user = verified.user;
    req.sessionId = verified.sessionId;
    req.sessionToken = token;
    return next();
  } catch (err) {
    return next(err);
  }
}

function requireRole(...allowedRoles) {
  const flatAllowed = allowedRoles.flat().map((r) => String(r).toLowerCase().trim());
  return (req, res, next) => {
    if (!req.user) {
      return next(new UnauthorizedError('Authentication required.'));
    }
    const userRole = String(req.user.role || '').toLowerCase();
    if (!flatAllowed.includes(userRole)) {
      return next(new ForbiddenError(`Forbidden: requires one of [${flatAllowed.join(', ')}].`));
    }
    return next();
  };
}

/**
 * Checks object-level ownership on a ticket row.
 */
function canAccessTicket(user, ticket) {
  if (!user || !ticket) return false;
  if (user.role === 'admin' || user.role === 'agent') return true;
  return Boolean(ticket.requester_id && ticket.requester_id === user.id);
}

function canModifyTicket(user, ticket) {
  if (!user || !ticket) return false;
  if (user.role === 'admin' || user.role === 'agent') return true;
  // Employees cannot alter priority/status/assignment of tickets; only add comments to own tickets
  return false;
}

module.exports = {
  extractToken,
  requireAuth,
  requireRole,
  canAccessTicket,
  canModifyTicket
};
