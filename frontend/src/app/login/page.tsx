"use client";

import React, { useState, useEffect, useMemo, Suspense } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  ShieldCheck,
  Sparkles,
  RefreshCw,
  AlertCircle,
  CheckCircle2,
  MailCheck,
  ArrowLeft,
  Check,
  X,
  KeyRound,
} from "lucide-react";
import { useAuth } from "@/context/AuthContext";
import { EMPLOYEE_DEPARTMENTS } from "@/lib/constants";
import { ApiError } from "@/lib/api";

type AuthMode =
  | "login"
  | "register"
  | "verify"
  | "verified"
  | "forgot-email"
  | "forgot-otp"
  | "forgot-reset";

type FieldErrors = Partial<
  Record<
    "fullName" | "username" | "email" | "department" | "employeeCode" | "password" | "confirmPassword" | "otp",
    string
  >
>;

const USERNAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{2,31}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const EMPLOYEE_CODE_RE = /^EMP-\d{3,6}$/i;

function formatCountdown(totalSeconds: number): string {
  const s = Math.max(0, totalSeconds);
  const mins = Math.floor(s / 60);
  const secs = s % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function LoginPageContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { login, register, verifyOtp, resendOtp, forgotPassword, verifyResetOtp, resetPassword, companyName } = useAuth();

  const initialMode: AuthMode = searchParams.get("tab") === "register" ? "register" : "login";
  const [mode, setMode] = useState<AuthMode>(initialMode);

  useEffect(() => {
    const tab = searchParams.get("tab");
    if (tab === "register") {
      setMode((prev) => (prev === "verify" || prev === "verified" ? prev : "register"));
    }
  }, [searchParams]);

  // Login & Register shared fields
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");

  // Registration-only fields
  const [fullName, setFullName] = useState("");
  const [username, setUsername] = useState("");
  const [department, setDepartment] = useState<string>("Engineering");
  const [employeeCode, setEmployeeCode] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");

  // OTP verification fields
  const [pendingEmail, setPendingEmail] = useState("");
  const [otp, setOtp] = useState("");
  const [expirySecondsLeft, setExpirySecondsLeft] = useState(0);
  const [cooldownSecondsLeft, setCooldownSecondsLeft] = useState(0);
  const [resending, setResending] = useState(false);

  // Forgot password fields (resetToken kept strictly in memory — never localStorage/URL)
  const [resetEmail, setResetEmail] = useState("");
  const [resetOtp, setResetOtp] = useState("");
  const [resetToken, setResetToken] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newConfirmPassword, setNewConfirmPassword] = useState("");

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});

  // Countdown timers on OTP screens
  useEffect(() => {
    if (mode !== "verify" && mode !== "forgot-otp") return;
    if (expirySecondsLeft <= 0 && cooldownSecondsLeft <= 0) return;
    const timer = setInterval(() => {
      setExpirySecondsLeft((prev) => (prev > 0 ? prev - 1 : 0));
      setCooldownSecondsLeft((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [mode, expirySecondsLeft, cooldownSecondsLeft]);

  const resetPasswordChecks = useMemo(() => {
    return [
      { label: "At least 8 characters", ok: newPassword.length >= 8 },
      { label: "One uppercase letter (A-Z)", ok: /[A-Z]/.test(newPassword) },
      { label: "One lowercase letter (a-z)", ok: /[a-z]/.test(newPassword) },
      { label: "One number (0-9)", ok: /[0-9]/.test(newPassword) },
      { label: "One special character (!@#$...)", ok: /[^A-Za-z0-9]/.test(newPassword) },
    ];
  }, [newPassword]);

  const allResetPasswordRulesMet = resetPasswordChecks.every((c) => c.ok);

  const passwordChecks = useMemo(() => {
    return [
      { label: "At least 8 characters", ok: password.length >= 8 },
      { label: "One uppercase letter (A-Z)", ok: /[A-Z]/.test(password) },
      { label: "One lowercase letter (a-z)", ok: /[a-z]/.test(password) },
      { label: "One number (0-9)", ok: /[0-9]/.test(password) },
      { label: "One special character (!@#$...)", ok: /[^A-Za-z0-9]/.test(password) },
    ];
  }, [password]);

  const allPasswordRulesMet = passwordChecks.every((c) => c.ok);

  const validateRegisterForm = (): FieldErrors => {
    const errs: FieldErrors = {};
    if (fullName.trim().length < 2 || fullName.trim().length > 120) {
      errs.fullName = "Full name must be between 2 and 120 characters.";
    }
    if (!USERNAME_RE.test(username.trim())) {
      errs.username = "3–32 chars (letters, numbers, '.', '_', '-'), starting with a letter or number.";
    }
    if (!EMAIL_RE.test(email.trim().toLowerCase())) {
      errs.email = "Please enter a valid work email address.";
    }
    if (!department || !(EMPLOYEE_DEPARTMENTS as readonly string[]).includes(department)) {
      errs.department = "Please select a valid department.";
    }
    if (!EMPLOYEE_CODE_RE.test(employeeCode.trim().toUpperCase())) {
      errs.employeeCode = "Use format EMP-123 to EMP-123456 (3–6 digits).";
    }
    if (!allPasswordRulesMet) {
      errs.password = "Password does not meet all security requirements below.";
    }
    if (confirmPassword !== password) {
      errs.confirmPassword = "Passwords do not match.";
    }
    return errs;
  };

  const resetMessages = () => {
    setError("");
    setSuccess("");
    setFieldErrors({});
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    resetMessages();

    if (mode === "register") {
      const clientErrors = validateRegisterForm();
      if (Object.keys(clientErrors).length > 0) {
        setFieldErrors(clientErrors);
        setError(Object.values(clientErrors)[0] || "Please correct the highlighted fields.");
        return;
      }
    }

    setSubmitting(true);
    try {
      if (mode === "login") {
        const user = await login(email, password);
        if (user.role === "admin" || user.role === "agent") {
          router.push("/console");
        } else {
          router.push("/employee");
        }
      } else if (mode === "register") {
        const result = await register({
          fullName: fullName.trim(),
          username: username.trim(),
          email: email.trim().toLowerCase(),
          department,
          employeeCode: employeeCode.trim().toUpperCase(),
          password,
          confirmPassword,
        });
        setPendingEmail(result.email);
        setOtp("");
        setExpirySecondsLeft(result.expiresInSeconds);
        setCooldownSecondsLeft(result.resendCooldownSeconds);
        setSuccess(result.message || "Verification code sent to your email address.");
        setMode("verify");
      }
    } catch (err: any) {
      if (err instanceof ApiError && err.details) {
        const d = err.details as { field?: keyof FieldErrors; fields?: FieldErrors };
        if (d.fields && typeof d.fields === "object") {
          setFieldErrors(d.fields);
        } else if (d.field) {
          setFieldErrors({ [d.field]: err.message });
        }
      }
      setError(err?.message || "Authentication failed. Please check your details.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    resetMessages();

    const cleanOtp = otp.trim();
    if (!/^\d{6}$/.test(cleanOtp)) {
      setFieldErrors({ otp: "Enter the 6-digit numeric code." });
      setError("Please enter a valid 6-digit verification code.");
      return;
    }

    setSubmitting(true);
    try {
      const result = await verifyOtp(pendingEmail, cleanOtp);
      setSuccess(result.message || "Email verified! You can now sign in.");
      setEmail(pendingEmail);
      setPassword("");
      setConfirmPassword("");
      setOtp("");
      setMode("verified");
    } catch (err: any) {
      setError(err?.message || "Invalid or expired verification code.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleResendOtp = async () => {
    if (cooldownSecondsLeft > 0 || resending) return;
    resetMessages();
    setResending(true);
    try {
      const result = await resendOtp(pendingEmail);
      setExpirySecondsLeft(result.expiresInSeconds);
      setCooldownSecondsLeft(result.resendCooldownSeconds);
      setOtp("");
      setSuccess(result.message || "A new verification code has been sent if a pending registration exists.");
    } catch (err: any) {
      setError(err?.message || "Unable to resend verification code right now.");
    } finally {
      setResending(false);
    }
  };

  const handleForgotEmailSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    resetMessages();
    const cleaned = resetEmail.trim().toLowerCase();
    if (!EMAIL_RE.test(cleaned)) {
      setFieldErrors({ email: "Please enter a valid work email address." });
      setError("Please enter a valid email address.");
      return;
    }
    setSubmitting(true);
    try {
      const result = await forgotPassword(cleaned);
      setResetEmail(cleaned);
      setResetOtp("");
      setResetToken("");
      setExpirySecondsLeft(result.expiresInSeconds);
      setCooldownSecondsLeft(result.resendCooldownSeconds);
      setSuccess(result.message);
      setMode("forgot-otp");
    } catch (err: any) {
      setError(err?.message || "Unable to request a password reset code right now.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleVerifyResetOtpSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    resetMessages();
    const cleanOtp = resetOtp.trim();
    if (!/^\d{6}$/.test(cleanOtp)) {
      setFieldErrors({ otp: "Enter the 6-digit numeric code." });
      setError("Please enter a valid 6-digit verification code.");
      return;
    }
    setSubmitting(true);
    try {
      const result = await verifyResetOtp(resetEmail, cleanOtp);
      setResetToken(result.resetToken);
      setResetOtp("");
      setNewPassword("");
      setNewConfirmPassword("");
      setSuccess("Code verified. Please choose a strong new password.");
      setMode("forgot-reset");
    } catch (err: any) {
      setError(err?.message || "Invalid or expired verification code.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleResendResetOtp = async () => {
    if (cooldownSecondsLeft > 0 || resending) return;
    resetMessages();
    setResending(true);
    try {
      const result = await forgotPassword(resetEmail);
      setExpirySecondsLeft(result.expiresInSeconds);
      setCooldownSecondsLeft(result.resendCooldownSeconds);
      setResetOtp("");
      setSuccess(result.message);
    } catch (err: any) {
      setError(err?.message || "Unable to resend verification code right now.");
    } finally {
      setResending(false);
    }
  };

  const handleResetPasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    resetMessages();
    const errs: FieldErrors = {};
    if (!allResetPasswordRulesMet) {
      errs.password = "Password does not meet all security requirements below.";
    }
    if (newConfirmPassword !== newPassword) {
      errs.confirmPassword = "Passwords do not match.";
    }
    if (Object.keys(errs).length > 0) {
      setFieldErrors(errs);
      setError("Please fix the highlighted fields below.");
      return;
    }
    setSubmitting(true);
    try {
      const result = await resetPassword(resetEmail, resetToken, newPassword, newConfirmPassword);
      setEmail(resetEmail);
      setPassword("");
      setResetToken("");
      setNewPassword("");
      setNewConfirmPassword("");
      setResetOtp("");
      setMode("login");
      setSuccess(result.message || "Password reset successfully. Please sign in with your new password.");
    } catch (err: any) {
      setError(err?.message || "Unable to reset password. Please restart recovery.");
    } finally {
      setSubmitting(false);
    }
  };

  const leaveRecoveryToLogin = () => {
    setResetToken("");
    setResetOtp("");
    setNewPassword("");
    setNewConfirmPassword("");
    setMode("login");
    resetMessages();
  };

  return (
    <div className="min-h-screen flex flex-col justify-center items-center py-8 sm:py-12 px-4">
      <div className="w-full max-w-md mb-4">
        <Link
          href="/"
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-brand-muted hover:text-brand-navy transition-colors"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>Back to Home</span>
        </Link>
      </div>
      <div className="w-full max-w-md bg-white border border-brand-border rounded-2xl p-6 sm:p-8 shadow-card space-y-6">
        <div className="text-center space-y-2">
          <div className="w-12 h-12 rounded-xl bg-brand-navy text-white flex items-center justify-center mx-auto shadow-sm">
            {mode === "verify" || mode === "verified" || mode === "forgot-otp" ? (
              <MailCheck className="w-6 h-6 text-brand-blue" />
            ) : mode === "forgot-email" || mode === "forgot-reset" ? (
              <KeyRound className="w-6 h-6 text-brand-blue" />
            ) : (
              <Sparkles className="w-6 h-6 text-brand-blue" />
            )}
          </div>
          <h1 className="text-2xl font-bold text-brand-navy tracking-tight">
            {mode === "login" && `Sign in to ${companyName}`}
            {mode === "register" && "Create Employee Account"}
            {mode === "verify" && "Verify Your Email"}
            {mode === "verified" && "Account Activated"}
            {mode === "forgot-email" && "Reset Your Password"}
            {mode === "forgot-otp" && "Enter Reset Code"}
            {mode === "forgot-reset" && "Create New Password"}
          </h1>
          <p className="text-xs text-brand-muted">
            {mode === "login" && "Server-verified session authentication with role-based access control."}
            {mode === "register" && "Self-registered accounts require email OTP verification and receive the Employee role."}
            {mode === "verify" && `Enter the 6-digit code sent to ${pendingEmail}.`}
            {mode === "verified" && "Your email is verified and your employee account is ready."}
            {mode === "forgot-email" && "Enter your registered work email to receive a 6-digit recovery code."}
            {mode === "forgot-otp" && "If an eligible account exists, enter the 6-digit code sent to your email."}
            {mode === "forgot-reset" && "Choose a strong new password. All previous sessions will be signed out."}
          </p>
        </div>

        {(mode === "forgot-email" || mode === "forgot-otp" || mode === "forgot-reset") && (
          <div className="grid grid-cols-3 gap-2 text-[10px] font-bold uppercase tracking-wider text-center">
            {[
              { id: "forgot-email", label: "1. Email" },
              { id: "forgot-otp", label: "2. Verify" },
              { id: "forgot-reset", label: "3. Reset" },
            ].map((step, i) => {
              const order = ["forgot-email", "forgot-otp", "forgot-reset"];
              const activeIdx = order.indexOf(mode);
              const done = i < activeIdx;
              const current = i === activeIdx;
              return (
                <div
                  key={step.id}
                  className={`py-1.5 rounded-md border ${
                    current
                      ? "bg-blue-50 border-blue-200 text-brand-blue"
                      : done
                      ? "bg-teal-50 border-teal-200 text-teal-700"
                      : "bg-slate-50 border-slate-200 text-slate-400"
                  }`}
                >
                  {step.label}
                </div>
              );
            })}
          </div>
        )}

        {(mode === "login" || mode === "register") && (
          <div className="grid grid-cols-2 p-1 bg-slate-100 rounded-lg text-xs font-semibold">
            <button
              type="button"
              onClick={() => {
                setMode("login");
                resetMessages();
              }}
              className={`py-2 rounded-md transition-colors ${
                mode === "login" ? "bg-white text-brand-navy shadow-sm" : "text-brand-muted hover:text-brand-navy"
              }`}
            >
              Sign In
            </button>
            <button
              type="button"
              onClick={() => {
                setMode("register");
                resetMessages();
              }}
              className={`py-2 rounded-md transition-colors ${
                mode === "register" ? "bg-white text-brand-navy shadow-sm" : "text-brand-muted hover:text-brand-navy"
              }`}
            >
              Register
            </button>
          </div>
        )}

        {error && (
          <div role="alert" className="p-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-xs flex items-start gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        {success && (
          <div role="status" className="p-3 rounded-lg bg-teal-50 border border-teal-200 text-teal-800 text-xs flex items-start gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{success}</span>
          </div>
        )}

        {/* FORGOT PASSWORD STEP 1: ENTER EMAIL */}
        {mode === "forgot-email" && (
          <form onSubmit={handleForgotEmailSubmit} className="space-y-4">
            <div>
              <label htmlFor="forgot-email-input" className="block text-xs font-semibold text-brand-navy mb-1">
                Registered Work Email *
              </label>
              <input
                id="forgot-email-input"
                type="email"
                required
                autoComplete="email"
                value={resetEmail}
                onChange={(e) => {
                  setResetEmail(e.target.value);
                  if (fieldErrors.email) setFieldErrors((prev) => ({ ...prev, email: undefined }));
                }}
                placeholder="name@company.com"
                className={`w-full h-10 px-3 rounded-lg border text-sm focus:outline-none focus:ring-2 focus:ring-brand-blue/20 focus:border-brand-blue ${
                  fieldErrors.email ? "border-red-400" : "border-brand-border"
                }`}
              />
              {fieldErrors.email && (
                <p className="text-[11px] text-red-600 mt-1">{fieldErrors.email}</p>
              )}
            </div>

            <button
              type="submit"
              disabled={submitting}
              className="w-full h-10 rounded-lg bg-brand-blue hover:bg-brand-blue-hover disabled:opacity-60 text-white font-semibold text-sm flex items-center justify-center gap-2 transition-colors"
            >
              {submitting && <RefreshCw className="w-4 h-4 animate-spin" />}
              <span>Send Reset Code</span>
            </button>

            <button
              type="button"
              onClick={leaveRecoveryToLogin}
              className="w-full py-2 text-xs font-semibold text-brand-muted hover:text-brand-navy flex items-center justify-center gap-1"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Back to Sign In</span>
            </button>
          </form>
        )}

        {/* FORGOT PASSWORD STEP 2: VERIFY 6-DIGIT OTP */}
        {mode === "forgot-otp" && (
          <form onSubmit={handleVerifyResetOtpSubmit} className="space-y-4">
            <div>
              <label htmlFor="reset-otp-input" className="block text-xs font-semibold text-brand-navy mb-1">
                6-Digit Reset Code *
              </label>
              <input
                id="reset-otp-input"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                required
                value={resetOtp}
                onChange={(e) => {
                  const digitsOnly = e.target.value.replace(/\D/g, "").slice(0, 6);
                  setResetOtp(digitsOnly);
                  if (fieldErrors.otp) setFieldErrors((prev) => ({ ...prev, otp: undefined }));
                }}
                placeholder="000000"
                className="w-full h-12 px-3 rounded-lg border border-brand-border text-center text-xl font-mono font-bold tracking-[0.5em] focus:outline-none focus:ring-2 focus:ring-brand-blue/20 focus:border-brand-blue"
              />
              {fieldErrors.otp && (
                <p className="text-[11px] text-red-600 mt-1">{fieldErrors.otp}</p>
              )}
            </div>

            <div className="flex items-center justify-between text-[11px]">
              {expirySecondsLeft > 0 ? (
                <span className="text-brand-muted">
                  Code expires in <strong className="font-mono text-brand-navy">{formatCountdown(expirySecondsLeft)}</strong>
                </span>
              ) : (
                <span className="text-red-600 font-semibold">
                  Code expired — please request a new one.
                </span>
              )}

              <button
                type="button"
                disabled={cooldownSecondsLeft > 0 || resending}
                onClick={handleResendResetOtp}
                className="font-semibold text-brand-blue hover:text-brand-blue-hover disabled:text-slate-400 disabled:cursor-not-allowed transition-colors"
              >
                {resending
                  ? "Sending..."
                  : cooldownSecondsLeft > 0
                  ? `Resend in ${cooldownSecondsLeft}s`
                  : "Resend Code"}
              </button>
            </div>

            <button
              type="submit"
              disabled={submitting || expirySecondsLeft <= 0}
              className="w-full h-10 rounded-lg bg-brand-blue hover:bg-brand-blue-hover disabled:opacity-60 text-white font-semibold text-sm flex items-center justify-center gap-2 transition-colors"
            >
              {submitting && <RefreshCw className="w-4 h-4 animate-spin" />}
              <span>Verify Code</span>
            </button>

            <button
              type="button"
              onClick={leaveRecoveryToLogin}
              className="w-full py-2 text-xs font-semibold text-brand-muted hover:text-brand-navy flex items-center justify-center gap-1"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Back to Sign In</span>
            </button>
          </form>
        )}

        {/* FORGOT PASSWORD STEP 3: NEW PASSWORD */}
        {mode === "forgot-reset" && (
          <form onSubmit={handleResetPasswordSubmit} className="space-y-4">
            <div>
              <label htmlFor="reset-new-password" className="block text-xs font-semibold text-brand-navy mb-1">
                New Password *
              </label>
              <input
                id="reset-new-password"
                type="password"
                required
                minLength={8}
                maxLength={128}
                autoComplete="new-password"
                value={newPassword}
                onChange={(e) => {
                  setNewPassword(e.target.value);
                  if (fieldErrors.password) setFieldErrors((prev) => ({ ...prev, password: undefined }));
                }}
                placeholder="Strong new password (8+ chars)"
                className={`w-full h-10 px-3 rounded-lg border text-sm focus:outline-none focus:ring-2 focus:ring-brand-blue/20 focus:border-brand-blue ${
                  fieldErrors.password ? "border-red-400" : "border-brand-border"
                }`}
              />
              {fieldErrors.password && (
                <p className="text-[11px] text-red-600 mt-1">{fieldErrors.password}</p>
              )}

              <ul className="mt-2 p-2.5 rounded-lg bg-slate-50 border border-slate-200 space-y-1">
                {resetPasswordChecks.map((rule) => (
                  <li
                    key={rule.label}
                    className={`text-[11px] flex items-center gap-1.5 ${
                      rule.ok ? "text-teal-700 font-medium" : "text-slate-500"
                    }`}
                  >
                    {rule.ok ? (
                      <Check className="w-3.5 h-3.5 text-teal-600 shrink-0" />
                    ) : (
                      <X className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                    )}
                    <span>{rule.label}</span>
                  </li>
                ))}
              </ul>
            </div>

            <div>
              <label htmlFor="reset-confirm-password" className="block text-xs font-semibold text-brand-navy mb-1">
                Confirm New Password *
              </label>
              <input
                id="reset-confirm-password"
                type="password"
                required
                maxLength={128}
                autoComplete="new-password"
                value={newConfirmPassword}
                onChange={(e) => {
                  setNewConfirmPassword(e.target.value);
                  if (fieldErrors.confirmPassword) setFieldErrors((prev) => ({ ...prev, confirmPassword: undefined }));
                }}
                placeholder="Re-enter new password"
                className={`w-full h-10 px-3 rounded-lg border text-sm focus:outline-none focus:ring-2 focus:ring-brand-blue/20 focus:border-brand-blue ${
                  fieldErrors.confirmPassword || (newConfirmPassword.length > 0 && newConfirmPassword !== newPassword)
                    ? "border-red-400"
                    : "border-brand-border"
                }`}
              />
              {newConfirmPassword.length > 0 && newConfirmPassword !== newPassword && (
                <p className="text-[11px] text-red-600 mt-1">Passwords do not match.</p>
              )}
              {newConfirmPassword.length > 0 && newConfirmPassword === newPassword && allResetPasswordRulesMet && (
                <p className="text-[11px] text-teal-700 mt-1 flex items-center gap-1">
                  <Check className="w-3.5 h-3.5" />
                  <span>Passwords match</span>
                </p>
              )}
            </div>

            <button
              type="submit"
              disabled={submitting}
              className="w-full h-10 rounded-lg bg-brand-blue hover:bg-brand-blue-hover disabled:opacity-60 text-white font-semibold text-sm flex items-center justify-center gap-2 transition-colors"
            >
              {submitting && <RefreshCw className="w-4 h-4 animate-spin" />}
              <span>Reset Password</span>
            </button>

            <button
              type="button"
              onClick={leaveRecoveryToLogin}
              className="w-full py-2 text-xs font-semibold text-brand-muted hover:text-brand-navy flex items-center justify-center gap-1"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Back to Sign In</span>
            </button>
          </form>
        )}

        {/* VERIFIED CONFIRMATION SCREEN */}
        {mode === "verified" && (
          <div className="space-y-4">
            <button
              type="button"
              onClick={() => {
                setMode("login");
                resetMessages();
              }}
              className="w-full h-10 rounded-lg bg-brand-blue hover:bg-brand-blue-hover text-white font-semibold text-sm transition-colors"
            >
              Proceed to Sign In
            </button>
          </div>
        )}

        {/* OTP VERIFICATION SCREEN */}
        {mode === "verify" && (
          <form onSubmit={handleVerifyOtp} className="space-y-4">
            <div>
              <label htmlFor="otp-input" className="block text-xs font-semibold text-brand-navy mb-1">
                6-Digit Verification Code *
              </label>
              <input
                id="otp-input"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                required
                value={otp}
                onChange={(e) => {
                  const digitsOnly = e.target.value.replace(/\D/g, "").slice(0, 6);
                  setOtp(digitsOnly);
                  if (fieldErrors.otp) setFieldErrors((prev) => ({ ...prev, otp: undefined }));
                }}
                placeholder="000000"
                className="w-full h-12 px-3 rounded-lg border border-brand-border text-center text-xl font-mono font-bold tracking-[0.5em] focus:outline-none focus:ring-2 focus:ring-brand-blue/20 focus:border-brand-blue"
              />
              {fieldErrors.otp && (
                <p className="text-[11px] text-red-600 mt-1">{fieldErrors.otp}</p>
              )}
            </div>

            <div className="flex items-center justify-between text-[11px]">
              {expirySecondsLeft > 0 ? (
                <span className="text-brand-muted">
                  Code expires in <strong className="font-mono text-brand-navy">{formatCountdown(expirySecondsLeft)}</strong>
                </span>
              ) : (
                <span className="text-red-600 font-semibold">
                  Code expired — please request a new one.
                </span>
              )}

              <button
                type="button"
                disabled={cooldownSecondsLeft > 0 || resending}
                onClick={handleResendOtp}
                className="font-semibold text-brand-blue hover:text-brand-blue-hover disabled:text-slate-400 disabled:cursor-not-allowed transition-colors"
              >
                {resending
                  ? "Sending..."
                  : cooldownSecondsLeft > 0
                  ? `Resend in ${cooldownSecondsLeft}s`
                  : "Resend OTP"}
              </button>
            </div>

            <button
              type="submit"
              disabled={submitting || expirySecondsLeft <= 0}
              className="w-full h-10 rounded-lg bg-brand-blue hover:bg-brand-blue-hover disabled:opacity-60 text-white font-semibold text-sm flex items-center justify-center gap-2 transition-colors"
            >
              {submitting && <RefreshCw className="w-4 h-4 animate-spin" />}
              <span>Verify & Activate Account</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setMode("login");
                resetMessages();
              }}
              className="w-full py-1.5 text-xs font-medium text-brand-muted hover:text-brand-navy flex items-center justify-center gap-1"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Back to Sign In</span>
            </button>
          </form>
        )}

        {/* LOGIN & REGISTER FORMS */}
        {(mode === "login" || mode === "register") && (
          <form onSubmit={handleSubmit} className="space-y-4" noValidate={mode === "register"}>
            {mode === "register" && (
              <>
                <div>
                  <label htmlFor="reg-fullname" className="block text-xs font-semibold text-brand-navy mb-1">
                    Full Name *
                  </label>
                  <input
                    id="reg-fullname"
                    type="text"
                    required
                    value={fullName}
                    onChange={(e) => {
                      setFullName(e.target.value);
                      if (fieldErrors.fullName) setFieldErrors((prev) => ({ ...prev, fullName: undefined }));
                    }}
                    placeholder="Alex Rivera"
                    className={`w-full h-10 px-3 rounded-lg border text-sm focus:outline-none focus:ring-2 focus:ring-brand-blue/20 focus:border-brand-blue ${
                      fieldErrors.fullName ? "border-red-400" : "border-brand-border"
                    }`}
                  />
                  {fieldErrors.fullName && (
                    <p className="text-[11px] text-red-600 mt-1">{fieldErrors.fullName}</p>
                  )}
                </div>

                <div>
                  <label htmlFor="reg-username" className="block text-xs font-semibold text-brand-navy mb-1">
                    Username *
                  </label>
                  <input
                    id="reg-username"
                    type="text"
                    required
                    autoComplete="username"
                    value={username}
                    onChange={(e) => {
                      setUsername(e.target.value);
                      if (fieldErrors.username) setFieldErrors((prev) => ({ ...prev, username: undefined }));
                    }}
                    placeholder="alex.rivera"
                    className={`w-full h-10 px-3 rounded-lg border text-sm focus:outline-none focus:ring-2 focus:ring-brand-blue/20 focus:border-brand-blue ${
                      fieldErrors.username ? "border-red-400" : "border-brand-border"
                    }`}
                  />
                  {fieldErrors.username && (
                    <p className="text-[11px] text-red-600 mt-1">{fieldErrors.username}</p>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="reg-dept" className="block text-xs font-semibold text-brand-navy mb-1">
                      Department *
                    </label>
                    <select
                      id="reg-dept"
                      required
                      value={department}
                      onChange={(e) => {
                        setDepartment(e.target.value);
                        if (fieldErrors.department) setFieldErrors((prev) => ({ ...prev, department: undefined }));
                      }}
                      className={`w-full h-10 px-2.5 rounded-lg border bg-white text-sm focus:outline-none focus:ring-2 focus:ring-brand-blue/20 focus:border-brand-blue ${
                        fieldErrors.department ? "border-red-400" : "border-brand-border"
                      }`}
                    >
                      {EMPLOYEE_DEPARTMENTS.map((dept) => (
                        <option key={dept} value={dept}>
                          {dept}
                        </option>
                      ))}
                    </select>
                    {fieldErrors.department && (
                      <p className="text-[11px] text-red-600 mt-1">{fieldErrors.department}</p>
                    )}
                  </div>

                  <div>
                    <label htmlFor="reg-empcode" className="block text-xs font-semibold text-brand-navy mb-1">
                      Employee ID *
                    </label>
                    <input
                      id="reg-empcode"
                      type="text"
                      required
                      value={employeeCode}
                      onChange={(e) => {
                        setEmployeeCode(e.target.value);
                        if (fieldErrors.employeeCode) setFieldErrors((prev) => ({ ...prev, employeeCode: undefined }));
                      }}
                      placeholder="EMP-1024"
                      className={`w-full h-10 px-3 rounded-lg border text-sm uppercase focus:outline-none focus:ring-2 focus:ring-brand-blue/20 focus:border-brand-blue ${
                        fieldErrors.employeeCode ? "border-red-400" : "border-brand-border"
                      }`}
                    />
                    {fieldErrors.employeeCode && (
                      <p className="text-[11px] text-red-600 mt-1">{fieldErrors.employeeCode}</p>
                    )}
                  </div>
                </div>
              </>
            )}

            <div>
              <label htmlFor="auth-email" className="block text-xs font-semibold text-brand-navy mb-1">
                Work Email *
              </label>
              <input
                id="auth-email"
                type="email"
                required
                autoComplete="email"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  if (fieldErrors.email) setFieldErrors((prev) => ({ ...prev, email: undefined }));
                }}
                placeholder="name@company.com"
                className={`w-full h-10 px-3 rounded-lg border text-sm focus:outline-none focus:ring-2 focus:ring-brand-blue/20 focus:border-brand-blue ${
                  fieldErrors.email ? "border-red-400" : "border-brand-border"
                }`}
              />
              {fieldErrors.email && (
                <p className="text-[11px] text-red-600 mt-1">{fieldErrors.email}</p>
              )}
            </div>

            <div>
              <div className="flex items-center justify-between mb-1">
                <label htmlFor="auth-password" className="block text-xs font-semibold text-brand-navy">
                  Password *
                </label>
                {mode === "login" && (
                  <button
                    type="button"
                    onClick={() => {
                      setResetEmail(email.trim());
                      setResetOtp("");
                      setResetToken("");
                      setNewPassword("");
                      setNewConfirmPassword("");
                      resetMessages();
                      setMode("forgot-email");
                    }}
                    className="text-[11px] font-semibold text-brand-blue hover:text-brand-blue-hover transition-colors"
                  >
                    Forgot password?
                  </button>
                )}
              </div>
              <input
                id="auth-password"
                type="password"
                required
                minLength={mode === "register" ? 8 : 1}
                autoComplete={mode === "login" ? "current-password" : "new-password"}
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  if (fieldErrors.password) setFieldErrors((prev) => ({ ...prev, password: undefined }));
                }}
                placeholder={mode === "register" ? "Strong password (8+ chars)" : "Enter password"}
                className={`w-full h-10 px-3 rounded-lg border text-sm focus:outline-none focus:ring-2 focus:ring-brand-blue/20 focus:border-brand-blue ${
                  fieldErrors.password ? "border-red-400" : "border-brand-border"
                }`}
              />
              {fieldErrors.password && (
                <p className="text-[11px] text-red-600 mt-1">{fieldErrors.password}</p>
              )}

              {mode === "register" && (
                <ul className="mt-2 p-2.5 rounded-lg bg-slate-50 border border-slate-200 space-y-1">
                  {passwordChecks.map((rule) => (
                    <li
                      key={rule.label}
                      className={`text-[11px] flex items-center gap-1.5 ${
                        rule.ok ? "text-teal-700 font-medium" : "text-slate-500"
                      }`}
                    >
                      {rule.ok ? (
                        <Check className="w-3.5 h-3.5 text-teal-600 shrink-0" />
                      ) : (
                        <X className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                      )}
                      <span>{rule.label}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {mode === "register" && (
              <div>
                <label htmlFor="reg-confirm-password" className="block text-xs font-semibold text-brand-navy mb-1">
                  Confirm Password *
                </label>
                <input
                  id="reg-confirm-password"
                  type="password"
                  required
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => {
                    setConfirmPassword(e.target.value);
                    if (fieldErrors.confirmPassword) setFieldErrors((prev) => ({ ...prev, confirmPassword: undefined }));
                  }}
                  placeholder="Re-enter password"
                  className={`w-full h-10 px-3 rounded-lg border text-sm focus:outline-none focus:ring-2 focus:ring-brand-blue/20 focus:border-brand-blue ${
                    fieldErrors.confirmPassword ? "border-red-400" : "border-brand-border"
                  }`}
                />
                {confirmPassword.length > 0 && confirmPassword !== password && (
                  <p className="text-[11px] text-red-600 mt-1">Passwords do not match.</p>
                )}
                {confirmPassword.length > 0 && confirmPassword === password && allPasswordRulesMet && (
                  <p className="text-[11px] text-teal-700 mt-1 flex items-center gap-1">
                    <Check className="w-3.5 h-3.5" />
                    <span>Passwords match</span>
                  </p>
                )}
                {fieldErrors.confirmPassword && confirmPassword === password && (
                  <p className="text-[11px] text-red-600 mt-1">{fieldErrors.confirmPassword}</p>
                )}
              </div>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="w-full h-10 rounded-lg bg-brand-blue hover:bg-brand-blue-hover disabled:opacity-60 text-white font-semibold text-sm flex items-center justify-center gap-2 transition-colors"
            >
              {submitting && <RefreshCw className="w-4 h-4 animate-spin" />}
              <span>{mode === "login" ? "Sign In" : "Send Verification Code"}</span>
            </button>
          </form>
        )}

        <div className="pt-3 border-t border-brand-border flex items-center justify-center gap-1.5 text-[11px] text-brand-muted">
          <ShieldCheck className="w-3.5 h-3.5 text-brand-success" />
          <span>Email OTP verification • HTTP-only sessions • bcrypt</span>
        </div>
      </div>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-screen flex items-center justify-center bg-brand-bg text-brand-muted">
          <RefreshCw className="w-5 h-5 animate-spin text-brand-blue" />
        </div>
      }
    >
      <LoginPageContent />
    </Suspense>
  );
}
