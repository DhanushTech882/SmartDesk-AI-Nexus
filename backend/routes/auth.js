/**
 * Authentication Routes:
 *   POST /api/auth/register
 *   POST /api/auth/login
 *   POST /api/auth/logout
 *   GET  /api/auth/me
 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const { z } = require('zod');
const {
  SESSION_COOKIE_NAME,
  buildCookieOptions,
  registerUser,
  loginUser,
  revokeSessionToken,
  updateUserProfile
} = require('../services/authService');
const { requireAuth, extractToken } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { asyncHandler } = require('../middleware/errorHandler');
const { recordAuditLog } = require('../db/repositories/auditRepo');

const router = express.Router();

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.AUTH_RATE_LIMIT_MAX || 25),
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: { code: 'RATE_LIMITED', message: 'Too many authentication attempts. Please try again later.' }
  }
});

const registerSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(8, 'Password must be at least 8 characters.').max(128),
  fullName: z.string().trim().min(2).max(120),
  department: z.string().trim().min(1).max(100).optional(),
  employeeCode: z.string().trim().max(40).optional()
});

const loginSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(1).max(128)
});

// Strict allowlist for self-service profile updates (strips role, email, id, isActive, etc.)
const profileUpdateSchema = z.object({
  fullName: z.string().trim().min(2, 'Full name must be at least 2 characters.').max(120),
  department: z.string().trim().min(1, 'Department is required.').max(100),
  employeeCode: z.string().trim().max(40).optional().nullable()
});

router.post(
  '/register',
  authLimiter,
  validate(registerSchema),
  asyncHandler(async (req, res) => {
    const user = await registerUser(req.body);
    await recordAuditLog({
      action: 'USER_REGISTERED',
      actorId: user.id,
      actorLabel: user.fullName,
      requestId: req.requestId,
      details: `New employee account registered: ${user.department}`
    });
    return res.status(201).json({ success: true, user });
  })
);

router.post(
  '/login',
  authLimiter,
  validate(loginSchema),
  asyncHandler(async (req, res) => {
    const { user, session } = await loginUser({
      email: req.body.email,
      password: req.body.password,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent']
    });

    res.cookie(SESSION_COOKIE_NAME, session.token, buildCookieOptions());

    await recordAuditLog({
      action: 'USER_LOGIN',
      actorId: user.id,
      actorLabel: user.fullName,
      requestId: req.requestId,
      details: `Authenticated session created (role: ${user.role}).`
    });

    return res.status(200).json({
      success: true,
      user,
      expiresAt: session.expiresAt
    });
  })
);

router.post(
  '/logout',
  asyncHandler(async (req, res) => {
    const token = extractToken(req);
    if (token) {
      await revokeSessionToken(token);
    }
    res.clearCookie(SESSION_COOKIE_NAME, { ...buildCookieOptions(), maxAge: 0 });
    return res.status(200).json({ success: true, message: 'Signed out successfully.' });
  })
);

router.get(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    return res.status(200).json({
      success: true,
      user: req.user
    });
  })
);

router.patch(
  '/profile',
  requireAuth,
  validate(profileUpdateSchema),
  asyncHandler(async (req, res) => {
    const updatedUser = await updateUserProfile(req.user.id, {
      fullName: req.body.fullName,
      department: req.body.department,
      employeeCode: req.body.employeeCode
    });

    await recordAuditLog({
      action: 'USER_PROFILE_UPDATED',
      actorId: req.user.id,
      actorLabel: updatedUser.fullName,
      requestId: req.requestId,
      details: `Updated self-service profile fields (department: ${updatedUser.department}).`
    });

    return res.status(200).json({
      success: true,
      user: updatedUser
    });
  })
);

module.exports = router;
