/**
 * Authentication Routes:
 *   GET   /api/auth/departments
 *   POST  /api/auth/register     (Step 1: validate 7 fields, send 6-digit OTP; no session created)
 *   POST  /api/auth/verify-otp   (Step 2: verify OTP, activate employee account; no session created)
 *   POST  /api/auth/resend-otp   (Resend fresh OTP with 60s cooldown & max limit)
 *   POST  /api/auth/forgot-password
 *   POST  /api/auth/verify-reset-otp
 *   POST  /api/auth/reset-password
 *   POST  /api/auth/login
 *   POST  /api/auth/logout
 *   GET   /api/auth/me
 *   PATCH /api/auth/profile
 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const { z } = require('zod');
const { EMPLOYEE_DEPARTMENTS } = require('../constants/itsm');
const {
  SESSION_COOKIE_NAME,
  buildCookieOptions,
  requestRegistrationOtp,
  verifyRegistrationOtp,
  resendRegistrationOtp,
  requestPasswordResetOtp,
  verifyPasswordResetOtp,
  resetPasswordWithToken,
  loginUser,
  revokeSessionToken,
  updateUserProfile
} = require('../services/authService');
const { getSmtpConfigStatus } = require('../services/emailService');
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

const otpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.OTP_RATE_LIMIT_MAX || 30),
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: { code: 'RATE_LIMITED', message: 'Too many verification requests. Please try again later.' }
  }
});

// Per-email sliding-window rate limiter (pairs with IP-based express-rate-limit)
const emailLimitBuckets = new Map();
function createEmailRateLimiter(prefix, maxRequests, windowMs = 15 * 60 * 1000) {
  return (req, res, next) => {
    const rawEmail = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (!rawEmail) return next();
    const key = `${prefix}:${rawEmail}`;
    const now = Date.now();
    const recent = (emailLimitBuckets.get(key) || []).filter((ts) => now - ts < windowMs);
    if (recent.length >= maxRequests) {
      return res.status(429).json({
        success: false,
        error: { code: 'RATE_LIMITED', message: 'Too many password reset requests for this email. Please try again later.' }
      });
    }
    recent.push(now);
    emailLimitBuckets.set(key, recent);
    if (emailLimitBuckets.size > 5000) {
      for (const [k, v] of emailLimitBuckets.entries()) {
        if (v.every((ts) => now - ts >= windowMs)) emailLimitBuckets.delete(k);
      }
    }
    return next();
  };
}

const forgotEmailLimiter = createEmailRateLimiter('forgot', Number(process.env.RESET_EMAIL_RATE_LIMIT_MAX || 10));
const verifyResetEmailLimiter = createEmailRateLimiter('verify_reset', Number(process.env.RESET_VERIFY_EMAIL_RATE_LIMIT_MAX || 15));
const resetPasswordEmailLimiter = createEmailRateLimiter('reset_pw', Number(process.env.RESET_PW_EMAIL_RATE_LIMIT_MAX || 10));

// Strict Zod schema (strips any supplied role, isActive, emailVerified, etc.)
const registerSchema = z.object({
  fullName: z.string().trim().min(2, 'Full name must be at least 2 characters.').max(120),
  username: z.string().trim().min(3, 'Username must be at least 3 characters.').max(32),
  email: z.string().trim().email('Please enter a valid email address.').max(254),
  department: z.string().trim().min(1, 'Department is required.').max(100),
  employeeCode: z.string().trim().min(1, 'Employee ID is required.').max(40),
  password: z.string().min(8, 'Password must be at least 8 characters.').max(128),
  confirmPassword: z.string().min(1, 'Please confirm your password.').max(128)
});

const verifyOtpSchema = z.object({
  email: z.string().trim().email('Please provide a valid email address.').max(254),
  otp: z.string().trim().regex(/^\d{6}$/, 'Verification code must be exactly 6 digits.')
});

const resendOtpSchema = z.object({
  email: z.string().trim().email('Please provide a valid email address.').max(254)
});

const forgotPasswordSchema = z.object({
  email: z.string().trim().email('Please enter a valid email address.').max(254)
});

const verifyResetOtpSchema = z.object({
  email: z.string().trim().email('Please provide a valid email address.').max(254),
  otp: z.string().trim().regex(/^\d{6}$/, 'Verification code must be exactly 6 digits.')
});

const resetPasswordSchema = z.object({
  email: z.string().trim().email('Please provide a valid email address.').max(254),
  resetToken: z.string().trim().regex(/^[a-f0-9]{64}$/i, 'Invalid or expired reset session.'),
  newPassword: z.string().min(8, 'Password must be at least 8 characters.').max(128),
  confirmPassword: z.string().min(1, 'Please confirm your new password.').max(128)
});

const loginSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(128)
});

// Strict allowlist for self-service profile updates (strips role, email, id, isActive, etc.)
const profileUpdateSchema = z.object({
  fullName: z.string().trim().min(2, 'Full name must be at least 2 characters.').max(120),
  department: z.string().trim().min(1, 'Department is required.').max(100),
  employeeCode: z.string().trim().max(40).optional().nullable()
});

router.get('/departments', (req, res) => {
  const emailStatus = getSmtpConfigStatus();
  return res.status(200).json({
    success: true,
    departments: EMPLOYEE_DEPARTMENTS,
    emailVerificationReady: emailStatus.configured
  });
});

router.post(
  '/register',
  authLimiter,
  validate(registerSchema),
  asyncHandler(async (req, res) => {
    const result = await requestRegistrationOtp({
      fullName: req.body.fullName,
      username: req.body.username,
      email: req.body.email,
      department: req.body.department,
      employeeCode: req.body.employeeCode,
      password: req.body.password,
      confirmPassword: req.body.confirmPassword
    });

    await recordAuditLog({
      action: 'USER_REGISTRATION_OTP_SENT',
      actorId: null,
      actorLabel: req.body.fullName,
      requestId: req.requestId,
      details: `Pending employee registration created (department: ${req.body.department}).`
    });

    return res.status(202).json({
      success: true,
      message: 'Verification code sent to your email address. Please enter the 6-digit code to activate your account.',
      ...result
    });
  })
);

router.post(
  '/verify-otp',
  otpLimiter,
  validate(verifyOtpSchema),
  asyncHandler(async (req, res) => {
    const user = await verifyRegistrationOtp({
      email: req.body.email,
      otp: req.body.otp
    });

    await recordAuditLog({
      action: 'USER_EMAIL_VERIFIED',
      actorId: user.id,
      actorLabel: user.fullName,
      requestId: req.requestId,
      details: `Employee account email verified and activated (department: ${user.department}).`
    });

    return res.status(201).json({
      success: true,
      verified: true,
      message: 'Email verified successfully. You can now sign in with your credentials.',
      user
    });
  })
);

router.post(
  '/resend-otp',
  otpLimiter,
  validate(resendOtpSchema),
  asyncHandler(async (req, res) => {
    const result = await resendRegistrationOtp({ email: req.body.email });
    return res.status(200).json({
      success: true,
      ...result
    });
  })
);

router.post(
  '/forgot-password',
  otpLimiter,
  validate(forgotPasswordSchema),
  forgotEmailLimiter,
  asyncHandler(async (req, res) => {
    const result = await requestPasswordResetOtp({ email: req.body.email });
    return res.status(200).json({
      success: true,
      ...result
    });
  })
);

router.post(
  '/verify-reset-otp',
  otpLimiter,
  validate(verifyResetOtpSchema),
  verifyResetEmailLimiter,
  asyncHandler(async (req, res) => {
    const result = await verifyPasswordResetOtp({
      email: req.body.email,
      otp: req.body.otp
    });
    return res.status(200).json({
      success: true,
      ...result
    });
  })
);

router.post(
  '/reset-password',
  otpLimiter,
  validate(resetPasswordSchema),
  resetPasswordEmailLimiter,
  asyncHandler(async (req, res) => {
    const result = await resetPasswordWithToken({
      email: req.body.email,
      resetToken: req.body.resetToken,
      newPassword: req.body.newPassword,
      confirmPassword: req.body.confirmPassword,
      requestId: req.requestId
    });
    res.clearCookie(SESSION_COOKIE_NAME, { ...buildCookieOptions(), maxAge: 0 });
    return res.status(200).json({
      success: true,
      ...result
    });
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
