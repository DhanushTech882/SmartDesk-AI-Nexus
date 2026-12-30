const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

// Isolated temp SQLite DB (never touches backend/data/smartdesk.db)
const tmpDbPath = path.join(os.tmpdir(), `smartdesk_reg_otp_${crypto.randomBytes(4).toString('hex')}.db`);
process.env.DB_CLIENT = 'sqlite';
process.env.SQLITE_DB_PATH = tmpDbPath;
process.env.BCRYPT_ROUNDS = '4';
process.env.NODE_ENV = 'test';
process.env.AUTH_RATE_LIMIT_MAX = '200';
process.env.OTP_RATE_LIMIT_MAX = '200';

const { ensureInitialized, query, closePool } = require('../db/pool');
const { bootstrapAdmin } = require('../db/bootstrapAdmin');
const { registerUser, loginUser } = require('../services/authService');
const { setMailTransport } = require('../services/emailService');
const { createApp } = require('../server');

function makePayload(overrides = {}) {
  return {
    fullName: 'Alice Rivera',
    username: 'alice.rivera',
    email: 'alice.rivera@originx.test',
    department: 'Engineering',
    employeeCode: 'EMP-1001',
    password: 'Strong!Pass123',
    confirmPassword: 'Strong!Pass123',
    ...overrides
  };
}

test('Secure Registration & Email OTP Verification Suite (20+ Security Cases)', async (t) => {
  let server;
  let baseUrl;
  const sentEmails = [];
  const latestOtpByEmail = new Map();

  const installMockMail = () => {
    setMailTransport({
      sendMail: async (mail) => {
        const match = String(mail.text || '').match(/\b(\d{6})\b/);
        const otp = match ? match[1] : null;
        sentEmails.push({ to: String(mail.to).toLowerCase(), otp, subject: mail.subject });
        if (otp) latestOtpByEmail.set(String(mail.to).toLowerCase(), otp);
        return { messageId: `mock-${sentEmails.length}` };
      }
    });
  };

  const registerRaw = async (body) => {
    const res = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    return { status: res.status, body: await res.json() };
  };

  const verifyRaw = async (email, otp) => {
    const res = await fetch(`${baseUrl}/api/auth/verify-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, otp })
    });
    return { status: res.status, body: await res.json() };
  };

  const resendRaw = async (email) => {
    const res = await fetch(`${baseUrl}/api/auth/resend-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email })
    });
    return { status: res.status, body: await res.json() };
  };

  const loginRaw = async (email, password) => {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });
    return { status: res.status, body: await res.json() };
  };

  t.before(async () => {
    await ensureInitialized();
    // Seed existing admin & agent accounts for regression tests
    await bootstrapAdmin({
      env: {
        ADMIN_EMAIL: 'admin-reg@originx.test',
        ADMIN_FULL_NAME: 'Existing Admin',
        ADMIN_PASSWORD: 'Admin!Strong#2026',
        BCRYPT_ROUNDS: '4'
      }
    });
    const agent = await registerUser({
      email: 'agent-reg@originx.test',
      password: 'Agent!Strong#2026',
      fullName: 'Existing Agent',
      department: 'IT Support',
      employeeCode: 'EMP-9001',
      username: 'existing.agent'
    });
    await query("UPDATE users SET role_id = (SELECT id FROM roles WHERE name = 'agent') WHERE id = $1", [agent.id]);

    const app = createApp();
    server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  t.after(async () => {
    setMailTransport(null);
    if (server) await new Promise((resolve) => server.close(resolve));
    await closePool();
    for (const suffix of ['', '-wal', '-shm']) {
      const f = `${tmpDbPath}${suffix}`;
      if (fs.existsSync(f)) {
        try { fs.unlinkSync(f); } catch (_) {}
      }
    }
  });

  await t.test('0. Fails explicitly with 503 when SMTP env vars are missing (never fakes delivery)', async () => {
    setMailTransport(null);
    const savedHost = process.env.SMTP_HOST;
    const savedUser = process.env.SMTP_USER;
    const savedPass = process.env.SMTP_PASS;
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASS;
    try {
      const r = await registerRaw(makePayload({ email: 'nosmtp@originx.test', username: 'nosmtp.user', employeeCode: 'EMP-8001' }));
      assert.equal(r.status, 503);
      assert.equal(r.body.error.code, 'EMAIL_DELIVERY_NOT_CONFIGURED');
      assert.ok(Array.isArray(r.body.error.details.missing));
      assert.ok(r.body.error.details.missing.includes('SMTP_HOST'));
    } finally {
      if (savedHost !== undefined) process.env.SMTP_HOST = savedHost;
      if (savedUser !== undefined) process.env.SMTP_USER = savedUser;
      if (savedPass !== undefined) process.env.SMTP_PASS = savedPass;
      installMockMail();
    }
  });

  await t.test('1. Successful registration creates pending record (hashed OTP, no user/session yet)', async () => {
    installMockMail();
    const r = await registerRaw(makePayload());
    assert.equal(r.status, 202);
    assert.equal(r.body.requiresVerification, true);
    assert.equal(r.body.otp, undefined, 'OTP must never be returned in API response');

    const otp = latestOtpByEmail.get('alice.rivera@originx.test');
    assert.match(otp, /^\d{6}$/);

    // Verify OTP is stored ONLY hashed, never plaintext
    const pendingRes = await query('SELECT * FROM pending_registrations WHERE email_norm = $1', ['alice.rivera@originx.test']);
    assert.equal(pendingRes.rowCount, 1);
    assert.notEqual(pendingRes.rows[0].otp_hash, otp);
    assert.ok(!pendingRes.rows[0].otp_hash.includes(otp));
    assert.ok(pendingRes.rows[0].otp_salt.length >= 32);

    // Must NOT exist in `users` yet
    const userCheck = await query('SELECT id FROM users WHERE LOWER(email) = $1', ['alice.rivera@originx.test']);
    assert.equal(userCheck.rowCount, 0);
  });

  await t.test('2. Invalid username rejected', async () => {
    for (const bad of ['ab', 'bad name!', '_leading', 'a'.repeat(33)]) {
      const r = await registerRaw(makePayload({ username: bad, email: 'badu@originx.test', employeeCode: 'EMP-2001' }));
      assert.equal(r.status, 400, `Expected 400 for username "${bad}"`);
    }
  });

  await t.test('3. Invalid email rejected', async () => {
    for (const bad of ['not-an-email', 'missing@', '@domain.com', 'a@b']) {
      const r = await registerRaw(makePayload({ email: bad, username: 'bade.user', employeeCode: 'EMP-2002' }));
      assert.equal(r.status, 400, `Expected 400 for email "${bad}"`);
    }
  });

  await t.test('4. Missing or unapproved department rejected', async () => {
    const r1 = await registerRaw(makePayload({ department: '', email: 'nodept@originx.test', username: 'nodept.user', employeeCode: 'EMP-2003' }));
    assert.equal(r1.status, 400);
    const r2 = await registerRaw(makePayload({ department: 'RandomFakeDept', email: 'fakedept@originx.test', username: 'fakedept.user', employeeCode: 'EMP-2004' }));
    assert.equal(r2.status, 400);
  });

  await t.test('5. Invalid employee ID rejected', async () => {
    for (const bad of ['', '1234', 'EMP-12', 'ABC-1234', 'EMP-1234567']) {
      const r = await registerRaw(makePayload({ employeeCode: bad, email: 'badid@originx.test', username: 'badid.user' }));
      assert.equal(r.status, 400, `Expected 400 for employeeCode "${bad}"`);
    }
  });

  await t.test('6. Weak password rejected', async () => {
    for (const bad of ['Short1!', 'alllowercase1!', 'ALLUPPERCASE1!', 'NoSpecialChar1', 'NoDigitsHere!']) {
      const r = await registerRaw(makePayload({ password: bad, confirmPassword: bad, email: 'weak@originx.test', username: 'weak.user', employeeCode: 'EMP-2005' }));
      assert.equal(r.status, 400, `Expected 400 for weak password "${bad}"`);
    }
  });

  await t.test('7. Password mismatch rejected', async () => {
    const r = await registerRaw(makePayload({ confirmPassword: 'Different!Pass123', email: 'mis@originx.test', username: 'mis.user', employeeCode: 'EMP-2006' }));
    assert.equal(r.status, 400);
  });

  await t.test('8–10. Duplicate username, email & employee ID rejected (case-insensitive & concurrent)', async () => {
    // Duplicate against Alice's active pending registration (different casing!)
    const dupUser = await registerRaw(makePayload({ username: 'ALICE.RIVERA', email: 'other1@originx.test', employeeCode: 'EMP-3001' }));
    assert.equal(dupUser.status, 409);
    assert.equal(dupUser.body.error.details?.field, 'username');

    const dupEmail = await registerRaw(makePayload({ username: 'other.user2', email: 'ALICE.RIVERA@ORIGINX.TEST', employeeCode: 'EMP-3002' }));
    assert.equal(dupEmail.status, 409);
    assert.equal(dupEmail.body.error.details?.field, 'email');

    const dupCode = await registerRaw(makePayload({ username: 'other.user3', email: 'other3@originx.test', employeeCode: 'emp-1001' }));
    assert.equal(dupCode.status, 409);
    assert.equal(dupCode.body.error.details?.field, 'employeeCode');

    // Race-condition simulation: 2 simultaneous registrations with same details
    const race = await Promise.all([
      registerRaw(makePayload({ username: 'racer.one', email: 'racer@originx.test', employeeCode: 'EMP-4444' })),
      registerRaw(makePayload({ username: 'racer.one', email: 'racer@originx.test', employeeCode: 'EMP-4444' }))
    ]);
    const statuses = race.map((x) => x.status).sort();
    assert.deepEqual(statuses, [202, 409]);
  });

  await t.test('11. Valid OTP verification activates account & prevents duplicate/login until verified', async () => {
    const otp = latestOtpByEmail.get('alice.rivera@originx.test');
    const ver = await verifyRaw('ALICE.RIVERA@ORIGINX.TEST', otp);
    assert.equal(ver.status, 201);
    assert.equal(ver.body.verified, true);
    assert.equal(ver.body.user.role, 'employee');
    assert.equal(ver.body.user.username, 'alice.rivera');
    assert.equal(ver.body.user.employeeCode, 'EMP-1001');
    assert.equal(ver.body.user.emailVerified, true);

    // Pending record deleted (single-use)
    const pendingLeft = await query('SELECT id FROM pending_registrations WHERE email_norm = $1', ['alice.rivera@originx.test']);
    assert.equal(pendingLeft.rowCount, 0);

    // Now Alice can sign in!
    const login = await loginRaw('alice.rivera@originx.test', 'Strong!Pass123');
    assert.equal(login.status, 200);
    assert.equal(login.body.user.role, 'employee');

    // Duplicates against now-active user rejected too
    const dupActiveUser = await registerRaw(makePayload({ username: 'Alice.Rivera', email: 'new1@originx.test', employeeCode: 'EMP-5001' }));
    assert.equal(dupActiveUser.status, 409);
    const dupActiveEmail = await registerRaw(makePayload({ username: 'newuser2', email: 'alice.rivera@originx.test', employeeCode: 'EMP-5002' }));
    assert.equal(dupActiveEmail.status, 409);
    const dupActiveCode = await registerRaw(makePayload({ username: 'newuser3', email: 'new3@originx.test', employeeCode: 'EMP-1001' }));
    assert.equal(dupActiveCode.status, 409);
  });

  await t.test('12 & 14. Invalid OTP rejected & reused OTP rejected', async () => {
    // Reusing Alice's already-used OTP fails
    const reused = await verifyRaw('alice.rivera@originx.test', latestOtpByEmail.get('alice.rivera@originx.test'));
    assert.equal(reused.status, 400);

    // Register Bob & test wrong OTP
    const r = await registerRaw(makePayload({
      fullName: 'Bob Tester',
      username: 'bob.tester',
      email: 'bob@originx.test',
      employeeCode: 'EMP-1002'
    }));
    assert.equal(r.status, 202);
    const realOtp = latestOtpByEmail.get('bob@originx.test');
    const wrongOtp = realOtp === '000000' ? '111111' : '000000';
    const bad = await verifyRaw('bob@originx.test', wrongOtp);
    assert.equal(bad.status, 400);
  });

  await t.test('13. Expired OTP rejected', async () => {
    await query(
      "UPDATE pending_registrations SET otp_expires_at = '2020-01-01T00:00:00.000Z' WHERE email_norm = $1",
      ['bob@originx.test']
    );
    const exp = await verifyRaw('bob@originx.test', latestOtpByEmail.get('bob@originx.test'));
    assert.equal(exp.status, 400);
    assert.match(exp.body.error.message, /expired/i);
  });

  await t.test('15. OTP brute-force attempt limit locks after 5 wrong attempts', async () => {
    const email = 'brute@originx.test';
    const r = await registerRaw(makePayload({
      fullName: 'Brute Test',
      username: 'brute.test',
      email,
      employeeCode: 'EMP-1003'
    }));
    assert.equal(r.status, 202);
    const realOtp = latestOtpByEmail.get(email);
    const wrongOtp = realOtp === '999999' ? '888888' : '999999';

    for (let i = 1; i <= 4; i += 1) {
      const attempt = await verifyRaw(email, wrongOtp);
      assert.equal(attempt.status, 400, `Attempt ${i} should be 400`);
    }
    const fifth = await verifyRaw(email, wrongOtp);
    assert.equal(fifth.status, 429, '5th wrong attempt must lock out');

    // Even real OTP is rejected once attempts exhausted!
    const afterLock = await verifyRaw(email, realOtp);
    assert.equal(afterLock.status, 429);
  });

  await t.test('16. OTP resend cooldown (60s), invalidates previous OTP & neutral non-existing email response', async () => {
    const email = 'resend@originx.test';
    const r = await registerRaw(makePayload({
      fullName: 'Resend Test',
      username: 'resend.test',
      email,
      employeeCode: 'EMP-1004'
    }));
    assert.equal(r.status, 202);
    const oldOtp = latestOtpByEmail.get(email);

    // Immediate resend blocked by 60s cooldown
    const tooSoon = await resendRaw(email);
    assert.equal(tooSoon.status, 429);

    // Non-existent email returns generic neutral 200 (no enumeration)
    const ghost = await resendRaw('nobody@originx.test');
    assert.equal(ghost.status, 200);
    assert.match(ghost.body.message, /If a pending registration exists/i);

    // Advance last_sent_at beyond 60s cooldown -> resend succeeds & invalidates old OTP
    const pastIso = new Date(Date.now() - 65 * 1000).toISOString();
    await query('UPDATE pending_registrations SET last_sent_at = $1 WHERE email_norm = $2', [pastIso, email]);
    const okResend = await resendRaw(email);
    assert.equal(okResend.status, 200);
    const newOtp = latestOtpByEmail.get(email);

    if (oldOtp !== newOtp) {
      const oldTry = await verifyRaw(email, oldOtp);
      assert.equal(oldTry.status, 400);
    }
    const newTry = await verifyRaw(email, newOtp);
    assert.equal(newTry.status, 201);
  });

  await t.test('17. Unverified user in users table cannot log in', async () => {
    await registerUser({
      email: 'unverified@originx.test',
      password: 'Unver!Pass123',
      fullName: 'Unverified User',
      department: 'Engineering',
      employeeCode: 'EMP-1005',
      username: 'unverified.user',
      emailVerified: false
    });
    const r = await loginRaw('unverified@originx.test', 'Unver!Pass123');
    assert.equal(r.status, 401);
    assert.match(r.body.error.message, /verify your email/i);
  });

  await t.test('18. Public registration enforces employee role even when admin/agent supplied', async () => {
    const email = 'escalate@originx.test';
    const r = await registerRaw(makePayload({
      fullName: 'Role Spoofer',
      username: 'role.spoofer',
      email,
      employeeCode: 'EMP-1006',
      role: 'admin'
    }));
    assert.equal(r.status, 202);
    const v = await verifyRaw(email, latestOtpByEmail.get(email));
    assert.equal(v.status, 201);
    assert.equal(v.body.user.role, 'employee');
  });

  await t.test('19 & 20. Existing Admin and Agent logins remain fully functional', async () => {
    const adminLogin = await loginUser({ email: 'admin-reg@originx.test', password: 'Admin!Strong#2026' });
    assert.equal(adminLogin.user.role, 'admin');
    assert.equal(adminLogin.user.emailVerified, true);

    const agentLogin = await loginUser({ email: 'agent-reg@originx.test', password: 'Agent!Strong#2026' });
    assert.equal(agentLogin.user.role, 'agent');
    assert.equal(agentLogin.user.emailVerified, true);

    // Audit log contains no plaintext OTPs
    const audits = await query('SELECT details, metadata FROM audit_logs');
    const dump = JSON.stringify(audits.rows);
    for (const sent of sentEmails) {
      if (sent.otp) {
        assert.ok(!dump.includes(sent.otp), 'Audit logs must never contain plaintext OTPs');
      }
    }
  });
});
