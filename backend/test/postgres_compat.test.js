const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

// Isolated temporary SQLite database — NEVER touches backend/data/smartdesk.db
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartdesk-pg-compat-test-'));
const tmpDbPath = path.join(tmpDir, 'test_pg_compat.db');
process.env.DB_CLIENT = 'sqlite';
process.env.SQLITE_DB_PATH = tmpDbPath;
process.env.BCRYPT_ROUNDS = '4';
process.env.NODE_ENV = 'test';

const { getSqliteDb, query, closePool } = require('../db/pool');
const { bootstrapAdmin } = require('../db/bootstrapAdmin');
const { registerUser, loginUser } = require('../services/authService');
const { createApp } = require('../server');

test('PostgreSQL SQL Compatibility Fixes — Boolean Portability & Audit Log UUID Validation', async (t) => {
  let server;
  let baseUrl;
  let admin;
  let agent;
  let emp;
  let adminToken;
  let agentToken;
  let empToken;
  let ticket;

  t.before(async () => {
    getSqliteDb();

    admin = await bootstrapAdmin({
      env: {
        ADMIN_EMAIL: 'pgcompat.admin@smartdesk.test',
        ADMIN_FULL_NAME: 'Compat Admin',
        ADMIN_PASSWORD: 'Admin!Strong#Pass2026',
        BCRYPT_ROUNDS: '4'
      }
    });

    emp = await registerUser({
      email: 'pgcompat.emp@smartdesk.test',
      password: 'Password123!',
      fullName: 'Compat Employee',
      department: 'Engineering'
    });

    agent = await registerUser({
      email: 'pgcompat.agent@smartdesk.test',
      password: 'Password123!',
      fullName: 'Compat Agent',
      department: 'IT Support'
    });
    await query("UPDATE users SET role_id = (SELECT id FROM roles WHERE name = 'agent') WHERE id = $1", [agent.id]);

    adminToken = (await loginUser({ email: admin.email, password: 'Admin!Strong#Pass2026' })).session.token;
    agentToken = (await loginUser({ email: agent.email, password: 'Password123!' })).session.token;
    empToken = (await loginUser({ email: emp.email, password: 'Password123!' })).session.token;

    const app = createApp();
    server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    const createRes = await fetch(`${baseUrl}/api/tickets`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${empToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'VPN drop test ticket',
        description: 'Testing portable boolean SQL paths.',
        category: 'Networking',
        priority: 'High'
      })
    });
    assert.equal(createRes.status, 201);
    ticket = (await createRes.json()).ticket;
  });

  t.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await closePool();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (_) {}
  });

  await t.test('static scan confirms no integer boolean literals remain in patched files', () => {
    const backendRoot = path.resolve(__dirname, '..');
    const files = [
      'services/authService.js',
      'db/bootstrapAdmin.js',
      'routes/adminUsers.js',
      'db/repositories/ticketRepo.js',
      'routes/operations.js',
      'routes/voice.js',
      'services/slaService.js'
    ];

    const forbidden = [
      /\bis_active\s*=\s*[01]\b/i,
      /\bis_internal\s*=\s*[01]\b/i,
      /\bis_current\s*=\s*[01]\b/i,
      /'Initial routing',\s*1\b/i,
      /,\s*0,\s*0,\s*\$6,\s*\$6/,
      /,\s*0,\s*\$7,\s*\$8,\s*\$9/,
      /nextActive\s*\?\s*1\s*:\s*0/
    ];

    for (const rel of files) {
      const content = fs.readFileSync(path.join(backendRoot, rel), 'utf-8');
      for (const re of forbidden) {
        assert.equal(re.test(content), false, `Found incompatible boolean pattern ${re} in ${rel}`);
      }
    }
  });

  await t.test('TRUE/FALSE and JS-boolean queries work across users, assignments, SLA, comments, notifications, and transcripts', async () => {
    // Users active/inactive filtering & JS boolean status toggle
    const activeRes = await fetch(`${baseUrl}/api/users?status=active`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(activeRes.status, 200);
    assert.equal((await activeRes.json()).total, 3);

    const deactRes = await fetch(`${baseUrl}/api/users/${emp.id}/status`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ isActive: false })
    });
    assert.equal(deactRes.status, 200);

    const inactiveRes = await fetch(`${baseUrl}/api/users?status=inactive`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(inactiveRes.status, 200);
    assert.equal((await inactiveRes.json()).total, 1);

    // Reactivate employee
    await fetch(`${baseUrl}/api/users/${emp.id}/status`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ isActive: true })
    });
    empToken = (await loginUser({ email: emp.email, password: 'Password123!' })).session.token;

    // Initial SLA record created with FALSE, FALSE
    const slaRow = await query('SELECT response_breached, resolution_breached FROM sla_records WHERE ticket_id = $1', [ticket.id]);
    assert.equal(slaRow.rowCount, 1);
    assert.equal(Boolean(slaRow.rows[0].response_breached), false);
    assert.equal(Boolean(slaRow.rows[0].resolution_breached), false);

    // Assignment flips previous is_current = FALSE and inserts new is_current = TRUE
    const assignRes = await fetch(`${baseUrl}/api/tickets/${ticket.id}/assign`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ assignedTeam: 'Networking Team', assignedUserId: agent.id, reason: 'Compat check' })
    });
    assert.equal(assignRes.status, 200);

    const assignRows = await query('SELECT is_current FROM ticket_assignments WHERE ticket_id = $1', [ticket.id]);
    assert.equal(assignRows.rowCount, 2);
    assert.equal(assignRows.rows.filter((r) => Boolean(r.is_current)).length, 1);

    // Comments & notifications filter c.is_internal = FALSE
    await fetch(`${baseUrl}/api/tickets/${ticket.id}/comments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'HIDDEN_INTERNAL_COMPAT', isInternal: true })
    });
    await fetch(`${baseUrl}/api/tickets/${ticket.id}/comments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'VISIBLE_PUBLIC_COMPAT', isInternal: false })
    });

    const empDetail = await (await fetch(`${baseUrl}/api/tickets/${ticket.id}`, {
      headers: { Authorization: `Bearer ${empToken}` }
    })).json();
    assert.equal(empDetail.comments.length, 1);
    assert.equal(empDetail.comments[0].body, 'VISIBLE_PUBLIC_COMPAT');

    const empNotifs = await (await fetch(`${baseUrl}/api/notifications`, {
      headers: { Authorization: `Bearer ${empToken}` }
    })).json();
    assert.ok(JSON.stringify(empNotifs).includes('VISIBLE_PUBLIC_COMPAT'));
    assert.ok(!JSON.stringify(empNotifs).includes('HIDDEN_INTERNAL_COMPAT'));

    // Transcript insert using audio_anonymized = FALSE
    const trId = crypto.randomUUID();
    await query(
      `INSERT INTO transcripts (id, user_id, file_name, audio_anonymized, raw_text, created_at, updated_at)
       VALUES ($1, $2, 'compat.wav', FALSE, 'Test transcript', $3, $3)`,
      [trId, emp.id, new Date().toISOString()]
    );
    const trRow = await query('SELECT audio_anonymized FROM transcripts WHERE id = $1', [trId]);
    assert.equal(trRow.rowCount, 1);
    assert.equal(Boolean(trRow.rows[0].audio_anonymized), false);
  });

  await t.test('GET /api/audit-logs validates ticketId UUID and returns 400 on malformed input', async () => {
    const bad1 = await fetch(`${baseUrl}/api/audit-logs?ticketId=not-a-uuid`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(bad1.status, 400);
    const bad1Json = await bad1.json();
    assert.equal(bad1Json.success, false);
    assert.equal(bad1Json.error.code, 'VALIDATION_ERROR');

    const bad2 = await fetch(`${baseUrl}/api/audit-logs?ticketId=12345`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(bad2.status, 400);

    // Valid UUID returns 200 with filtered audit logs
    const valid = await fetch(`${baseUrl}/api/audit-logs?ticketId=${ticket.id}`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(valid.status, 200);
    const validJson = await valid.json();
    assert.equal(validJson.success, true);
    assert.ok(validJson.auditLogs.length >= 2);
    assert.ok(validJson.auditLogs.every((l) => l.ticket_id === ticket.id));

    // Empty ticketId treated as omitted
    const empty = await fetch(`${baseUrl}/api/audit-logs?ticketId=`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(empty.status, 200);

    // Employee still gets 403 before query validation
    const empBlocked = await fetch(`${baseUrl}/api/audit-logs?ticketId=not-a-uuid`, {
      headers: { Authorization: `Bearer ${empToken}` }
    });
    assert.equal(empBlocked.status, 403);
  });
});
