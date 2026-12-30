/**
 * Forgot Password / Email OTP Reset Security Suite (SQLite & PostgreSQL portable).
 *
 * Covers:
 *  - Fail-fast 503 when SMTP unconfigured (before DB lookup)
 *  - Invalid email validation (400)
 *  - Cryptographically hashed OTP storage (never plaintext)
 *  - Account enumeration protection (registered vs missing vs inactive)
 *  - Resend cooldown (60s) & OTP rotation
 *  - Expired OTP rejection
 *  - Invalid OTP & attempt limit (5 max -> 429)
 *  - Single-use OTP replay prevention
 *  - Weak password & mismatch rejection
 *  - Successful reset (old pw fails, new pw works)
 *  - ALL active sessions revoked after reset
 *  - PASSWORD_RESET_COMPLETED audit log (no plaintext OTP/password)
 *  - Concurrent double-reset race & token replay prevention
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const bcrypt = require('bcryptjs');

const usePostgres = Boolean(process.env.TEST_PW_RESET_PG_URL);
let tmpDir = null;

if (usePostgres) {
  process.env.DB_CLIENT = 'postgres';
  process.env.DATABASE_URL = process.env.TEST_PW_RESET_PG_URL;
} else {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartdesk-pw-reset-'));
  process.env.DB_CLIENT = 'sqlite';
  process.env.SQLITE_DB_PATH = path.join(tmpDir, 'pw_reset.sqlite');
}

process.env.BCRYPT_ROUNDS = '4';
process.env.OTP_RATE_LIMIT_MAX = '500';
process.env.AUTH_RATE_LIMIT_MAX = '500';
process.env.API_RATE_LIMIT_MAX = '2000';
process.env.RESET_EMAIL_RATE_LIMIT_MAX = '100';
process.env.RESET_VERIFY_EMAIL_RATE_LIMIT_MAX = '100';
process.env.RESET_PW_EMAIL_RATE_LIMIT_MAX = '100';
process.env.SMTP_FROM = 'noreply@smartdesk.test';

const { ensureInitialized, query, closePool } = require('../db/pool');
const emailService = require('../services/emailService');
const { createApp } = require('../server');

const OLD_PASS = 'OldStrong!2026#Pass';
const NEW_PASS = 'NewStrong!2026#Pass';
const sentEmails = [];
const runTag = crypto.randomBytes(4).toString('hex');
const activeEmail = `reset.active.${runTag}@smartdesk.test`;
const inactiveEmail = `reset.inactive.${runTag}@smartdesk.test`;
const missingEmail = `reset.missing.${runTag}@smartdesk.test`;

let server;
let baseUrl;
let activeUserId;

function extractOtp(emailObj) {
  const m = String(emailObj?.text || '').match(/\b(\d{6})\b/);
  return m ? m[1] : null;
}

function cookieFrom(res) {
  const arr = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  return arr.map((c) => c.split(';')[0]).join('; ');
}

async function req(method, urlPath, { cookie, body } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json, res };
}

function attachMockMail() {
  emailService.setMailTransport({
    async sendMail(msg) {
      sentEmails.push({ to: msg.to, subject: msg.subject, text: msg.text || '', at: Date.now() });
      return { messageId: `<reset-mock-${crypto.randomUUID()}@smartdesk.test>`, accepted: [msg.to], rejected: [] };
    }
  });
}

test(`Password Reset OTP Suite (${usePostgres ? 'PostgreSQL' : 'SQLite'})`, async (t) => {
  await ensureInitialized();
  const hash = await bcrypt.hash(OLD_PASS, 4);
  const now = new Date().toISOString();
  const roles = (await query('SELECT id, name FROM roles')).rows;
  const empRoleId = roles.find((r) => r.name === 'employee').id;

  activeUserId = crypto.randomUUID();
  const inactiveUserId = crypto.randomUUID();

  await query(
    `INSERT INTO users (id, email, password_hash, full_name, department, employee_code, role_id, is_active, email_verified, created_at, updated_at)
     VALUES ($1, $2, $3, 'Reset Active User', 'Engineering', $4, $5, TRUE, TRUE, $6, $6)`,
    [activeUserId, activeEmail, hash, `EMP-${Math.floor(10000 + Math.random() * 89999)}`, empRoleId, now]
  );
  await query(
    `INSERT INTO users (id, email, password_hash, full_name, department, employee_code, role_id, is_active, email_verified, created_at, updated_at)
     VALUES ($1, $2, $3, 'Reset Inactive User', 'Operations', $4, $5, FALSE, TRUE, $6, $6)`,
    [inactiveUserId, inactiveEmail, hash, `EMP-${Math.floor(10000 + Math.random() * 89999)}`, empRoleId, now]
  );

  const app = createApp();
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    emailService.setMailTransport(null);
    await new Promise((resolve) => server.close(resolve));
    if (usePostgres) {
      await query('DELETE FROM audit_logs WHERE actor_id = $1', [activeUserId]).catch(() => {});
      await query('DELETE FROM users WHERE id IN ($1, $2)', [activeUserId, inactiveUserId]).catch(() => {});
    }
    await closePool();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await t.test('1. Fails fast with 503 when SMTP delivery is not configured', async () => {
    emailService.setMailTransport(null);
    const savedHost = process.env.SMTP_HOST;
    const savedUser = process.env.SMTP_USER;
    const savedPass = process.env.SMTP_PASS;
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASS;
    try {
      const r = await req('POST', '/api/auth/forgot-password', { body: { email: activeEmail } });
      assert.equal(r.status, 503);
      assert.equal(r.json?.error?.code, 'EMAIL_DELIVERY_NOT_CONFIGURED');
    } finally {
      if (savedHost !== undefined) process.env.SMTP_HOST = savedHost;
      if (savedUser !== undefined) process.env.SMTP_USER = savedUser;
      if (savedPass !== undefined) process.env.SMTP_PASS = savedPass;
      attachMockMail();
    }
  });

  await t.test('2. Invalid email format rejected with 400', async () => {
    const r = await req('POST', '/api/auth/forgot-password', { body: { email: 'not-an-email' } });
    assert.equal(r.status, 400);
  });

  await t.test('3. Enumeration protection: registered, missing & inactive return identical 200', async () => {
    sentEmails.length = 0;
    const rActive = await req('POST', '/api/auth/forgot-password', { body: { email: activeEmail } });
    const rMissing = await req('POST', '/api/auth/forgot-password', { body: { email: missingEmail } });
    const rInactive = await req('POST', '/api/auth/forgot-password', { body: { email: inactiveEmail } });

    assert.equal(rActive.status, 200);
    assert.equal(rMissing.status, 200);
    assert.equal(rInactive.status, 200);
    assert.equal(rActive.json.message, rMissing.json.message);
    assert.equal(rActive.json.message, rInactive.json.message);
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].to, activeEmail);

    const otp = extractOtp(sentEmails[0]);
    assert.match(otp, /^\d{6}$/);

    // Verify plaintext OTP is NOT stored in DB
    const dbRow = (await query('SELECT otp_hash, otp_salt FROM password_reset_otps WHERE email_norm = $1', [activeEmail])).rows[0];
    assert.ok(dbRow);
    assert.notEqual(dbRow.otp_hash, otp);
    assert.ok(!dbRow.otp_hash.includes(otp));
    assert.ok(dbRow.otp_hash.length === 64);
  });

  await t.test('4. Resend cooldown (60s) suppresses duplicate email neutrally', async () => {
    const countBefore = sentEmails.length;
    const r = await req('POST', '/api/auth/forgot-password', { body: { email: activeEmail } });
    assert.equal(r.status, 200);
    assert.equal(sentEmails.length, countBefore);
  });

  await t.test('5. Expired OTP rejected (400) and purged', async () => {
    const pastIso = new Date(Date.now() - 60 * 1000).toISOString();
    await query('UPDATE password_reset_otps SET otp_expires_at = $1, last_sent_at = $1 WHERE email_norm = $2', [pastIso, activeEmail]);
    const oldOtp = extractOtp(sentEmails[0]);
    const r = await req('POST', '/api/auth/verify-reset-otp', { body: { email: activeEmail, otp: oldOtp } });
    assert.equal(r.status, 400);
    const left = (await query('SELECT id FROM password_reset_otps WHERE email_norm = $1', [activeEmail])).rowCount;
    assert.equal(left, 0);
  });

  await t.test('6. Attempt limit (5 invalid guesses -> 429 lockout)', async () => {
    sentEmails.length = 0;
    await req('POST', '/api/auth/forgot-password', { body: { email: activeEmail } });
    const realOtp = extractOtp(sentEmails[0]);
    const wrongOtp = realOtp === '000000' ? '111111' : '000000';

    for (let i = 1; i <= 4; i += 1) {
      const r = await req('POST', '/api/auth/verify-reset-otp', { body: { email: activeEmail, otp: wrongOtp } });
      assert.equal(r.status, 400, `Attempt ${i} should be 400`);
    }
    const r5 = await req('POST', '/api/auth/verify-reset-otp', { body: { email: activeEmail, otp: wrongOtp } });
    assert.equal(r5.status, 429, '5th failed attempt should lock with 429');

    // Even the real OTP is now blocked until resend
    const rReal = await req('POST', '/api/auth/verify-reset-otp', { body: { email: activeEmail, otp: realOtp } });
    assert.equal(rReal.status, 429);
  });

  let issuedResetToken;
  await t.test('7. Resend after cooldown rotates OTP, invalidates prior OTP & verifies once (replay blocked)', async () => {
    const prevOtp = extractOtp(sentEmails[0]);
    const pastSent = new Date(Date.now() - 65 * 1000).toISOString();
    await query('UPDATE password_reset_otps SET last_sent_at = $1 WHERE email_norm = $2', [pastSent, activeEmail]);

    sentEmails.length = 0;
    const resendRes = await req('POST', '/api/auth/forgot-password', { body: { email: activeEmail } });
    assert.equal(resendRes.status, 200);
    assert.equal(sentEmails.length, 1);
    const freshOtp = extractOtp(sentEmails[0]);

    if (prevOtp !== freshOtp) {
      const rOld = await req('POST', '/api/auth/verify-reset-otp', { body: { email: activeEmail, otp: prevOtp } });
      assert.equal(rOld.status, 400);
    }

    const verifyOk = await req('POST', '/api/auth/verify-reset-otp', { body: { email: activeEmail, otp: freshOtp } });
    assert.equal(verifyOk.status, 200);
    assert.equal(verifyOk.json?.verified, true);
    assert.match(verifyOk.json?.resetToken || '', /^[a-f0-9]{64}$/i);
    issuedResetToken = verifyOk.json.resetToken;

    // Replay same OTP immediately -> rejected!
    const replay = await req('POST', '/api/auth/verify-reset-otp', { body: { email: activeEmail, otp: freshOtp } });
    assert.equal(replay.status, 400);
  });

  await t.test('8. Weak password, mismatch & invalid resetToken rejected (400)', async () => {
    const weak = await req('POST', '/api/auth/reset-password', {
      body: { email: activeEmail, resetToken: issuedResetToken, newPassword: 'weak', confirmPassword: 'weak' }
    });
    assert.equal(weak.status, 400);

    const mismatch = await req('POST', '/api/auth/reset-password', {
      body: { email: activeEmail, resetToken: issuedResetToken, newPassword: NEW_PASS, confirmPassword: 'Different!2026#Pass' }
    });
    assert.equal(mismatch.status, 400);

    const badTok = await req('POST', '/api/auth/reset-password', {
      body: { email: activeEmail, resetToken: 'a'.repeat(64), newPassword: NEW_PASS, confirmPassword: NEW_PASS }
    });
    assert.equal(badTok.status, 400);
  });

  await t.test('9. Concurrent double-reset: exactly 1 succeeds, revokes ALL sessions & logs audit', async () => {
    // Create 2 active sessions on old password
    const s1 = await req('POST', '/api/auth/login', { body: { email: activeEmail, password: OLD_PASS } });
    const s2 = await req('POST', '/api/auth/login', { body: { email: activeEmail, password: OLD_PASS } });
    assert.equal(s1.status, 200);
    assert.equal(s2.status, 200);
    const c1 = cookieFrom(s1.res);
    const c2 = cookieFrom(s2.res);

    sentEmails.length = 0;
    const [rA, rB] = await Promise.all([
      req('POST', '/api/auth/reset-password', {
        body: { email: activeEmail, resetToken: issuedResetToken, newPassword: NEW_PASS, confirmPassword: NEW_PASS }
      }),
      req('POST', '/api/auth/reset-password', {
        body: { email: activeEmail, resetToken: issuedResetToken, newPassword: NEW_PASS, confirmPassword: NEW_PASS }
      })
    ]);

    const statuses = [rA.status, rB.status].sort();
    assert.deepEqual(statuses, [200, 400], `Expected exactly one 200 and one 400, got ${statuses}`);

    const winner = rA.status === 200 ? rA : rB;
    assert.equal(winner.json?.sessionsRevoked, 2);

    // Token replay after completion rejected
    const replay = await req('POST', '/api/auth/reset-password', {
      body: { email: activeEmail, resetToken: issuedResetToken, newPassword: NEW_PASS, confirmPassword: NEW_PASS }
    });
    assert.equal(replay.status, 400);

    // Both previously active sessions are now revoked (401)
    assert.equal((await req('GET', '/api/auth/me', { cookie: c1 })).status, 401);
    assert.equal((await req('GET', '/api/auth/me', { cookie: c2 })).status, 401);

    // Old password rejected, new password succeeds
    assert.equal((await req('POST', '/api/auth/login', { body: { email: activeEmail, password: OLD_PASS } })).status, 401);
    const newLogin = await req('POST', '/api/auth/login', { body: { email: activeEmail, password: NEW_PASS } });
    assert.equal(newLogin.status, 200);

    // Audit log PASSWORD_RESET_COMPLETED created without leaking secrets
    const auditRes = await query(
      "SELECT action, details FROM audit_logs WHERE actor_id = $1 AND action = 'PASSWORD_RESET_COMPLETED'",
      [activeUserId]
    );
    assert.equal(auditRes.rowCount, 1);
    assert.ok(!String(auditRes.rows[0].details).includes(NEW_PASS));
    assert.ok(!String(auditRes.rows[0].details).includes(OLD_PASS));

    // Confirmation email sent (mocked)
    assert.equal(sentEmails.length, 1);
    assert.match(sentEmails[0].subject, /password was changed/i);
  });
});
