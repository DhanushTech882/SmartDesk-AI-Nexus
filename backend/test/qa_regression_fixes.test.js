/**
 * Regression Tests for Confirmed E2E QA Fixes
 *
 * Covers:
 *  1. Login email trimming (leading/trailing whitespace succeeds).
 *  2. POST /api/tickets and PUT /api/tickets/:id reject unrecognized categories (400)
 *     while preserving known category aliases.
 *  3. POST /api/tickets/:id/submit-resolution rejects duplicate pending_admin submission (409).
 *  4. approve-resolution / reject-resolution reject CLOSED tickets (409),
 *     while POST /api/tickets/:id/close remains idempotent (200) on CLOSED tickets.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const bcrypt = require('bcryptjs');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartdesk-qa-reg-'));
process.env.DB_CLIENT = 'sqlite';
process.env.SQLITE_DB_PATH = path.join(tmpDir, 'qa_reg.sqlite');
process.env.ADMIN_NOTIFICATION_EMAIL = 'admin.reg@smartdesk.test';
process.env.SMTP_FROM = 'noreply@smartdesk.test';
process.env.BCRYPT_ROUNDS = '4';
process.env.AUTH_RATE_LIMIT_MAX = '500';
process.env.API_RATE_LIMIT_MAX = '2000';

const { ensureInitialized, query, closePool } = require('../db/pool');
const emailService = require('../services/emailService');
const { createApp } = require('../server');

const TEST_PASS = 'QaReg!2026#Pass';
let server;
let baseUrl;
let adminCookie;
let agentCookie;
let empCookie;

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

test('E2E QA Bug-Fix Regression Suite', async (t) => {
  await ensureInitialized();
  emailService.setMailTransport({
    async sendMail(msg) {
      return { messageId: `<reg-${crypto.randomUUID()}@smartdesk.test>`, accepted: [msg.to], rejected: [] };
    }
  });

  const hash = await bcrypt.hash(TEST_PASS, 4);
  const now = new Date().toISOString();
  const roles = (await query('SELECT id, name FROM roles')).rows;
  const roleId = Object.fromEntries(roles.map((r) => [r.name, r.id]));

  for (const [email, name, role, code] of [
    ['admin.reg@smartdesk.test', 'Reg Admin', 'admin', 'EMP-8101'],
    ['agent.reg@smartdesk.test', 'Reg Agent', 'agent', 'EMP-8102'],
    ['emp.reg@smartdesk.test', 'Reg Employee', 'employee', 'EMP-8103']
  ]) {
    await query(
      `INSERT INTO users (id, email, password_hash, full_name, department, employee_code, role_id, is_active, email_verified, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'Engineering', $5, $6, TRUE, TRUE, $7, $7)`,
      [crypto.randomUUID(), email, hash, name, code, roleId[role], now]
    );
  }

  const app = createApp();
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    emailService.setMailTransport(null);
    await new Promise((resolve) => server.close(resolve));
    await closePool();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await t.test('1. Login trims leading and trailing spaces in email', async () => {
    const empRes = await req('POST', '/api/auth/login', {
      body: { email: '  emp.reg@smartdesk.test  ', password: TEST_PASS }
    });
    assert.equal(empRes.status, 200);
    assert.equal(empRes.json?.user?.email, 'emp.reg@smartdesk.test');
    empCookie = cookieFrom(empRes.res);

    const adminRes = await req('POST', '/api/auth/login', {
      body: { email: 'admin.reg@smartdesk.test', password: TEST_PASS }
    });
    assert.equal(adminRes.status, 200);
    adminCookie = cookieFrom(adminRes.res);

    const agentRes = await req('POST', '/api/auth/login', {
      body: { email: 'agent.reg@smartdesk.test', password: TEST_PASS }
    });
    assert.equal(agentRes.status, 200);
    agentCookie = cookieFrom(agentRes.res);
  });

  await t.test('2. POST & PUT /api/tickets reject invalid category (400) while keeping valid aliases', async () => {
    const badCreate = await req('POST', '/api/tickets', {
      cookie: empCookie,
      body: { title: 'Bad category test', description: 'Should return HTTP 400.', category: 'TOTALLY_FAKE_CAT_XYZ', priority: 'High' }
    });
    assert.equal(badCreate.status, 400);

    const aliasCreate = await req('POST', '/api/tickets', {
      cookie: empCookie,
      body: { title: 'Alias category test', description: 'VPN alias should map to Networking.', category: 'vpn', priority: 'High' }
    });
    assert.equal(aliasCreate.status, 201);
    assert.equal(aliasCreate.json?.ticket?.category, 'Networking');

    const badPut = await req('PUT', `/api/tickets/${aliasCreate.json.ticket.id}`, {
      cookie: agentCookie,
      body: { category: 'NOT_A_REAL_CATEGORY' }
    });
    assert.equal(badPut.status, 400);

    const aliasPut = await req('PUT', `/api/tickets/${aliasCreate.json.ticket.id}`, {
      cookie: agentCookie,
      body: { category: 'cloud' }
    });
    assert.equal(aliasPut.status, 200);
    assert.equal(aliasPut.json?.ticket?.category, 'Infrastructure');
  });

  await t.test('3. Duplicate submit-resolution rejected (409) & CLOSED guards preserved', async () => {
    const created = await req('POST', '/api/tickets', {
      cookie: empCookie,
      body: { title: 'Resolution guard ticket', description: 'Verify duplicate pending & closed guards.', category: 'Hardware', priority: 'Medium' }
    });
    assert.equal(created.status, 201);
    const tid = created.json.ticket.id;

    const sub1 = await req('POST', `/api/tickets/${tid}/submit-resolution`, {
      cookie: agentCookie,
      body: { resolutionSummary: 'Replaced battery module', troubleshootingSteps: 'Swapped battery and ran diagnostics.' }
    });
    assert.equal(sub1.status, 201);

    const sub2 = await req('POST', `/api/tickets/${tid}/submit-resolution`, {
      cookie: agentCookie,
      body: { resolutionSummary: 'Second duplicate submission', troubleshootingSteps: 'Duplicate while pending_admin.' }
    });
    assert.equal(sub2.status, 409);

    const appRes = await req('POST', `/api/tickets/${tid}/approve-resolution`, {
      cookie: adminCookie,
      body: { adminComment: 'Approved.' }
    });
    assert.equal(appRes.status, 200);

    const mailRes = await req('POST', `/api/tickets/${tid}/send-final-email`, {
      cookie: adminCookie,
      body: {}
    });
    assert.equal(mailRes.status, 200);

    const close1 = await req('POST', `/api/tickets/${tid}/close`, { cookie: adminCookie });
    assert.equal(close1.status, 200);
    assert.equal(close1.json?.ticket?.workflow_stage, 'CLOSED');

    // Close on already CLOSED ticket remains idempotent (200)
    const close2 = await req('POST', `/api/tickets/${tid}/close`, { cookie: adminCookie });
    assert.equal(close2.status, 200);
    assert.equal(close2.json?.ticket?.workflow_stage, 'CLOSED');

    // Approve / reject on CLOSED ticket returns 409
    const approveClosed = await req('POST', `/api/tickets/${tid}/approve-resolution`, { cookie: adminCookie, body: {} });
    assert.equal(approveClosed.status, 409);
    const rejectClosed = await req('POST', `/api/tickets/${tid}/reject-resolution`, {
      cookie: adminCookie,
      body: { adminComment: 'Should fail on closed ticket.' }
    });
    assert.equal(rejectClosed.status, 409);
  });
});
