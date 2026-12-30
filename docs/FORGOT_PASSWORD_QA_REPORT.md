# SmartDesk AI Nexus — Forgot Password (Email OTP) Implementation & QA Report

**Date (UTC):** `2026-12-30`  
**Branch / Base Commit:** `main` @ `63b6273` *(all Forgot Password changes left uncommitted per strict Git rules)*  
**Databases Tested:** Isolated scratch SQLite + disposable local Docker PostgreSQL `17` (`postgres:17-alpine`, removed after run)  
**Email Mode:** Mocked transport (`setMailTransport` — zero real emails sent, zero OTPs logged)  
**Production SQLite & Supabase:** **Untouched**

---

## 1. API Contracts

All three routes mount under `/api/auth` in [auth.js](file:///C:/dhanush/Projects/Projects/SmartDesk-AI-Nexus/backend/routes/auth.js) with both IP-based (`express-rate-limit`) and per-email sliding-window rate limiters:

### `POST /api/auth/forgot-password`
- **Request:** `{ "email": "employee@company.com" }` (trimmed, validated email, max `254`).
- **Response (`200` — always generic, prevents account enumeration):**
  ```json
  {
    "success": true,
    "sent": true,
    "message": "If an eligible account exists for this email address, a 6-digit password reset code has been sent.",
    "expiresInSeconds": 300,
    "resendCooldownSeconds": 60
  }
  ```
- **Errors:** `400` (invalid email), `429` (rate limit), `503 EMAIL_DELIVERY_NOT_CONFIGURED` (checked *before* DB lookup so SMTP state never leaks account existence), `502 EMAIL_DELIVERY_FAILED` (SMTP send failure — previous OTP state restored / row deleted).

### `POST /api/auth/verify-reset-otp`
- **Request:** `{ "email": "employee@company.com", "otp": "123456" }` (6 digits).
- **Response (`200`):**
  ```json
  {
    "success": true,
    "verified": true,
    "resetToken": "<64-char hex CSPRNG opaque token>",
    "expiresInSeconds": 300
  }
  ```
- **Errors:** `400` (invalid/expired/replayed OTP, shows remaining attempts when matching an active OTP), `429` (5 failed attempts lockout / rate limit).
- **Replay safety:** Clears `otp_hash` immediately upon issuing `resetToken` (stored SHA-256 hashed as `reset_token_hash`).

### `POST /api/auth/reset-password`
- **Request:**
  ```json
  {
    "email": "employee@company.com",
    "resetToken": "<64-char hex token>",
    "newPassword": "<strong password>",
    "confirmPassword": "<matching password>"
  }
  ```
- **Response (`200`):**
  ```json
  {
    "success": true,
    "reset": true,
    "message": "Password updated successfully. Please sign in with your new password.",
    "sessionsRevoked": 2
  }
  ```
- **Atomic transaction side effects:** Updates `users.password_hash` (`bcrypt`, `BCRYPT_ROUNDS`), deletes the `password_reset_otps` row (prevents replay & concurrent races), revokes **all** active rows in `sessions` for that user (`revoked_at = now`), clears the caller's session cookie, and writes `PASSWORD_RESET_COMPLETED` to `audit_logs` (zero OTP/password inside details). Sends a best-effort security confirmation email after commit.

---

## 2. Database Migrations (Additive & Portable)

| Engine | Migration File | Objects Created |
|---|---|---|
| **SQLite** | [005_password_reset_otps.sql](file:///C:/dhanush/Projects/Projects/SmartDesk-AI-Nexus/backend/db/sqlite/005_password_reset_otps.sql) | `password_reset_otps` table + `idx_password_reset_expires_at` + `idx_password_reset_user_id` |
| **PostgreSQL** | [006_password_reset_otps.sql](file:///C:/dhanush/Projects/Projects/SmartDesk-AI-Nexus/backend/db/migrations/006_password_reset_otps.sql) | `password_reset_otps` table (`UUID`, `TIMESTAMPTZ`) + `2` indexes + `trg_password_reset_otps_updated_at` trigger (`set_updated_at()`) |

*(Note: Deferred `database/security/006_email_delivery_recovery.draft.sql` was left completely untouched. On Supabase PostgreSQL cutover, grant `smartdesk_app` `SELECT, INSERT, UPDATE, DELETE` + matching Tier A RLS policies on `password_reset_otps`.)*

---

## 3. Security Controls Implemented

- **CSPRNG OTPs:** `crypto.randomInt(0, 10 ** 6)` zero-padded 6-digit codes.
- **No plaintext secrets stored/logged:** OTP stored as per-row salted HMAC-SHA256 (`otp_hash` + `otp_salt`); reset token stored as SHA-256 (`reset_token_hash`); React holds `resetToken` strictly in memory (never `localStorage` or URL query string); email logs never include OTPs or passwords.
- **Timing-safe comparison:** `crypto.timingSafeEqual` via `timingSafeHexEqual()`.
- **Expiry & throttling:** 5-min OTP TTL, 5-min reset-token TTL, 60s resend cooldown, max 3 resends, max 5 wrong OTP attempts (`429`), IP rate limit + per-email sliding-window rate limit.
- **Account enumeration protection:** Identical `200` message for existing, missing, inactive, unverified, cooldown, and resend-cap requests.
- **Concurrency & replay safety:** `SELECT ... FOR UPDATE` on PostgreSQL + `BEGIN IMMEDIATE` on SQLite inside `withTransaction()`; OTP hash cleared on verify; reset row deleted on password update.
- **Full session revocation:** Updates all `sessions` rows (`revoked_at IS NULL`) for the user immediately on reset.
- **Audit trail:** Inserts `PASSWORD_RESET_COMPLETED` into `audit_logs` atomically inside the reset transaction.

---

## 4. Actual Test Execution Results

| Suite | Result | Exact Counts |
|---|:---:|---|
| **Backend SQLite regression (`npm test`)** | **PASS** | **`144` passed, `0` failed, `1` skipped** (`postgres_integration.test.js` skipped in SQLite run) |
| **New `password_reset.test.js` (SQLite)** | **PASS** | Included in `144` pass above (`10/10` subtests passing) |
| **New `password_reset.test.js` (PostgreSQL `17`)** | **PASS** | **`10` passed, `0` failed** (`566.2ms`; all `6/6` migrations applied, `0` mismatches) |
| **PostgreSQL `17` integration (`postgres_integration.test.js`)** | **PASS** | **`8` passed, `0` failed, `0` skipped** (`9.20s`; container `smartdesk-pg17-pwreset` removed) |
| **Frontend TypeScript (`npx tsc --noEmit`)** | **PASS** | Exit `0` |
| **Frontend production build (`npm run build`)** | **PASS** | Exit `0` (`13/13` routes; warning: no ESLint config) |
| **`git diff --check`** | **PASS** | Exit `0` |

### Browser Interactive E2E Results (`http://127.0.0.1:3099/login`)
- **`Forgot password?` link & Step 1 UI (`1366×768`):** **PASS**
- **Step 1 responsive (`1920×1080`, `1366×768`, `768×1024`, `390×844`):** **PASS** (`0px` horizontal overflow across all `4` viewports)
- **Step 2 transition, generic message, live `5:00` countdown & `60s` disabled cooldown:** **PASS**
- **Invalid OTP (`000000`):** **PASS** (`400`, inline `"Invalid verification code. 4 attempts remaining."`)
- **Step 2 responsive (`390×844`, `768×1024`):** **PASS** (`0px` overflow)
- **Valid mocked OTP → Step 3 (`3. Reset`, 5-rule strength checklist):** **PASS** (`200`)
- **Step 3 responsive (`390×844`, `768×1024`):** **PASS** (`0px` overflow)
- **Password mismatch validation:** **PASS** (inline `"Passwords do not match."`)
- **Weak password (`weak`):** **NOTE** — HTML5 `minLength={8}` blocked React `onSubmit` with native browser validation tooltip (checklist visually highlighted 4 unmet rules).
- **Valid reset → Sign In redirect + success banner + pre-filled email:** **PASS** (`200`)
- **Old password rejected (`401`) & new password logs in to `/employee` (`200`):** **PASS**
- **Console errors:** **`0`**; **Unexpected HTTP `>= 400`:** **`0`**

---

## 5. Production Database Safety (`backend/data/smartdesk.db*`)

| File | Bytes | Last Modified (UTC) | SHA-256 |
|---|---:|---|---|
| `smartdesk.db` | `499,712` | `2026-12-23T09:46:24.8631200Z` | `8f915b27e60291e76e61b92eb4b1d02bbc755fc67e6c253aef3c61b975aa6a22` |
| `smartdesk.db-wal` | `2,686,272` | `2026-12-29T13:30:00.6332758Z` | `52f98705f6644626fc15fb0529894e220d8d3d9b99fccded75526e8880c7bdbb` |
| `smartdesk.db-shm` | `32,768` | `2026-12-30T04:21:15.1957599Z` | `a608a9842b152d24ccf7d99df0d94a715a5c8b2d0872645e146136e8328cc391` |

Zero Supabase connections or writes occurred.

---

## 6. Known Limitations / Not Tested
1. **Live SMTP delivery (Brevo):** **NOT TESTED** — mocked transport used throughout per strict safety rules.
2. **Supabase deployment of PG migration `006_password_reset_otps.sql`:** **NOT EXECUTED** — requires separate approval plus corresponding `smartdesk_app` grants & Tier A RLS policies before cutover.
3. **In-memory per-email rate limiter:** Uses process memory in `auth.js` (fine for single-instance deployment; move to Redis/shared store for multi-replica horizontal scaling).
4. **HTML5 `minLength={8}` on Step 3:** Triggers native browser tooltip on passwords shorter than 8 chars before React's inline error banner runs (security unaffected; server also enforces strong password rules).
5. **Pre-existing `postgres_integration.test.js` SMTP hygiene:** Test #7 triggers caught `EAUTH` from `backend/.env` (safe, no emails sent).

---

## 7. Modified & Created Files (No Git Write Operations)
- **Created (`4`):**
  - [005_password_reset_otps.sql](file:///C:/dhanush/Projects/Projects/SmartDesk-AI-Nexus/backend/db/sqlite/005_password_reset_otps.sql)
  - [006_password_reset_otps.sql](file:///C:/dhanush/Projects/Projects/SmartDesk-AI-Nexus/backend/db/migrations/006_password_reset_otps.sql)
  - [password_reset.test.js](file:///C:/dhanush/Projects/Projects/SmartDesk-AI-Nexus/backend/test/password_reset.test.js)
  - [FORGOT_PASSWORD_QA_REPORT.md](file:///C:/dhanush/Projects/Projects/SmartDesk-AI-Nexus/docs/FORGOT_PASSWORD_QA_REPORT.md)
- **Modified (`6`):**
  - [emailService.js](file:///C:/dhanush/Projects/Projects/SmartDesk-AI-Nexus/backend/services/emailService.js)
  - [authService.js](file:///C:/dhanush/Projects/Projects/SmartDesk-AI-Nexus/backend/services/authService.js)
  - [auth.js](file:///C:/dhanush/Projects/Projects/SmartDesk-AI-Nexus/backend/routes/auth.js)
  - [migration_status_readonly.test.js](file:///C:/dhanush/Projects/Projects/SmartDesk-AI-Nexus/backend/test/migration_status_readonly.test.js)
  - [AuthContext.tsx](file:///C:/dhanush/Projects/Projects/SmartDesk-AI-Nexus/frontend/src/context/AuthContext.tsx)
  - [login/page.tsx](file:///C:/dhanush/Projects/Projects/SmartDesk-AI-Nexus/frontend/src/app/login/page.tsx)
