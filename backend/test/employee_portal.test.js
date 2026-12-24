const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

// Isolated temporary SQLite database — NEVER touches backend/data/smartdesk.db or legacy files
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartdesk-emp-portal-test-'));
const tmpDbPath = path.join(tmpDir, 'test_employee_portal.db');
process.env.DB_CLIENT = 'sqlite';
process.env.SQLITE_DB_PATH = tmpDbPath;
process.env.BCRYPT_ROUNDS = '4';
process.env.NODE_ENV = 'test';

const { getSqliteDb, query, closePool } = require('../db/pool');
const { registerUser, loginUser } = require('../services/authService');
const { createApp } = require('../server');

test('Employee Self-Service Portal — Positive & Negative Authorization', async (t) => {
  let server;
  let baseUrl;
  let empA;
  let empB;
  let agent;
  let admin;
  let empAToken;
  let empBToken;
  let agentToken;
  let adminToken;
  let ticketA;
  let ticketB;

  t.before(async () => {
    getSqliteDb();

    empA = await registerUser({
      email: 'alice.emp@smartdesk.test',
      password: 'Password123!',
      fullName: 'Alice Employee',
      department: 'Engineering'
    });
    empB = await registerUser({
      email: 'bob.emp@smartdesk.test',
      password: 'Password123!',
      fullName: 'Bob Employee',
      department: 'Finance'
    });
    agent = await registerUser({
      email: 'agent.ops@smartdesk.test',
      password: 'Password123!',
      fullName: 'Ops Agent',
      department: 'IT Support'
    });
    await query("UPDATE users SET role_id = (SELECT id FROM roles WHERE name = 'agent') WHERE id = $1", [agent.id]);

    admin = await registerUser({
      email: 'admin.ops@smartdesk.test',
      password: 'Password123!',
      fullName: 'Ops Admin',
      department: 'SRE'
    });
    await query("UPDATE users SET role_id = (SELECT id FROM roles WHERE name = 'admin') WHERE id = $1", [admin.id]);

    empAToken = (await loginUser({ email: empA.email, password: 'Password123!' })).session.token;
    empBToken = (await loginUser({ email: empB.email, password: 'Password123!' })).session.token;
    agentToken = (await loginUser({ email: agent.email, password: 'Password123!' })).session.token;
    adminToken = (await loginUser({ email: admin.email, password: 'Password123!' })).session.token;

    const app = createApp();
    server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  t.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await closePool();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (_) {}
  });

  await t.test('Employee A creates ticket; requester_id comes from session and protected fields cannot be spoofed', async () => {
    const res = await fetch(`${baseUrl}/api/tickets`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${empAToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        title: 'Cannot connect to staging VPN',
        description: 'VPN drops every 5 minutes after TLS handshake timeout.',
        category: 'Networking',
        priority: 'High',
        // Attempt mass assignment / spoofing
        requester_id: empB.id,
        requesterId: empB.id,
        assigned_agent_id: agent.id,
        status: 'Resolved',
        role: 'admin'
      })
    });
    assert.equal(res.status, 201);
    const data = await res.json();
    ticketA = data.ticket;
    assert.equal(ticketA.requester_id, empA.id);
    assert.equal(ticketA.assigned_agent_id, null);
    assert.equal(ticketA.status, 'Open');

    const resB = await fetch(`${baseUrl}/api/tickets`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${empBToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        title: 'Payroll portal password locked',
        description: 'Locked out of payroll portal after MFA reset.',
        category: 'Accounts',
        priority: 'Medium'
      })
    });
    assert.equal(resB.status, 201);
    ticketB = (await resB.json()).ticket;
    assert.equal(ticketB.requester_id, empB.id);
  });

  await t.test('Employee A can list/search only own tickets and read own ticket details', async () => {
    const listRes = await fetch(`${baseUrl}/api/tickets?search=VPN`, {
      headers: { Authorization: `Bearer ${empAToken}` }
    });
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.total, 1);
    assert.equal(listJson.tickets[0].id, ticketA.id);

    const detailRes = await fetch(`${baseUrl}/api/tickets/${ticketA.id}`, {
      headers: { Authorization: `Bearer ${empAToken}` }
    });
    assert.equal(detailRes.status, 200);
    const detailJson = await detailRes.json();
    assert.equal(detailJson.ticket.id, ticketA.id);

    const suggRes = await fetch(`${baseUrl}/api/tickets/${ticketA.id}/suggestions`, {
      headers: { Authorization: `Bearer ${empAToken}` }
    });
    assert.equal(suggRes.status, 200);
    const suggJson = await suggRes.json();
    assert.ok(Array.isArray(suggJson.suggestions) && suggJson.suggestions.length > 0);
  });

  await t.test('Employee A CANNOT read, update, comment, or fetch suggestions on Employee B ticket', async () => {
    const readRes = await fetch(`${baseUrl}/api/tickets/${ticketB.id}`, {
      headers: { Authorization: `Bearer ${empAToken}` }
    });
    assert.equal(readRes.status, 403);

    const updateRes = await fetch(`${baseUrl}/api/tickets/${ticketB.id}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${empAToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ status: 'Closed', priority: 'Low', requester_id: empA.id })
    });
    assert.equal(updateRes.status, 403);

    const commentRes = await fetch(`${baseUrl}/api/tickets/${ticketB.id}/comments`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${empAToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ body: 'Trying to peek at Bob ticket' })
    });
    assert.equal(commentRes.status, 403);

    const suggRes = await fetch(`${baseUrl}/api/tickets/${ticketB.id}/suggestions`, {
      headers: { Authorization: `Bearer ${empAToken}` }
    });
    assert.equal(suggRes.status, 403);
  });

  await t.test('Employee A CANNOT modify own ticket priority/category/status, assign, or delete', async () => {
    const putRes = await fetch(`${baseUrl}/api/tickets/${ticketA.id}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${empAToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ priority: 'Critical', category: 'Cybersecurity', status: 'Resolved' })
    });
    assert.equal(putRes.status, 403);

    const assignRes = await fetch(`${baseUrl}/api/tickets/${ticketA.id}/assign`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${empAToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ assignedTeam: 'Networking Team', assignedUserId: agent.id })
    });
    assert.equal(assignRes.status, 403);

    const delRes = await fetch(`${baseUrl}/api/tickets/${ticketA.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${empAToken}` }
    });
    assert.equal(delRes.status, 403);
  });

  await t.test('Employee A can add a public comment (isInternal forced false) and internal notes stay hidden', async () => {
    // Employee tries to submit internal note -> forced public + logged as COMMENT_ADDED
    const empCommentRes = await fetch(`${baseUrl}/api/tickets/${ticketA.id}/comments`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${empAToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ body: 'Adding extra VPN error code 691.', isInternal: true })
    });
    assert.equal(empCommentRes.status, 201);
    const empCommentJson = await empCommentRes.json();
    assert.equal(empCommentJson.comment.is_internal, false);

    // Agent adds an internal note and a public reply to Employee A's ticket
    const internalRes = await fetch(`${baseUrl}/api/tickets/${ticketA.id}/comments`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${agentToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ body: 'SECRET_INTERNAL_AGENT_DIAGNOSTIC', isInternal: true })
    });
    assert.equal(internalRes.status, 201);

    const publicRes = await fetch(`${baseUrl}/api/tickets/${ticketA.id}/comments`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${agentToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ body: 'Checking VPN gateway logs now.', isInternal: false })
    });
    assert.equal(publicRes.status, 201);

    // Employee A sees ONLY the 2 public comments and NO internal audit logs
    const detailRes = await fetch(`${baseUrl}/api/tickets/${ticketA.id}`, {
      headers: { Authorization: `Bearer ${empAToken}` }
    });
    assert.equal(detailRes.status, 200);
    const detailJson = await detailRes.json();
    assert.equal(detailJson.comments.length, 2);
    assert.ok(!JSON.stringify(detailJson).includes('SECRET_INTERNAL_AGENT_DIAGNOSTIC'));
    assert.ok(!detailJson.auditLogs.some((a) => a.action === 'INTERNAL_NOTE_ADDED'));

    // Verify Employee A's spoofed isInternal attempt was logged as COMMENT_ADDED, not INTERNAL_NOTE_ADDED
    const internalAudits = await query(
      "SELECT actor_id, action FROM audit_logs WHERE ticket_id = $1 AND action = 'INTERNAL_NOTE_ADDED'",
      [ticketA.id]
    );
    assert.equal(internalAudits.rowCount, 1);
    assert.equal(internalAudits.rows[0].actor_id, agent.id);
  });

  await t.test('Employee A profile update allows safe fields only and blocks role tampering', async () => {
    const patchRes = await fetch(`${baseUrl}/api/auth/profile`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${empAToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        fullName: 'Alice Updated',
        department: 'Platform Engineering',
        employeeCode: 'EMP-4040',
        // Attempt privilege escalation / identity spoofing
        role: 'admin',
        id: admin.id,
        email: 'hacked@smartdesk.test',
        isActive: false
      })
    });
    assert.equal(patchRes.status, 200);
    const patchJson = await patchRes.json();
    assert.equal(patchJson.user.id, empA.id);
    assert.equal(patchJson.user.email, empA.email);
    assert.equal(patchJson.user.role, 'employee');
    assert.equal(patchJson.user.fullName, 'Alice Updated');
    assert.equal(patchJson.user.department, 'Platform Engineering');
    assert.equal(patchJson.user.employeeCode, 'EMP-4040');
    assert.equal(patchJson.user.isActive, true);
  });

  await t.test('Notifications are strictly scoped to global advisories and employee own tickets', async () => {
    // Agent replies to Bob's ticket (must NOT appear in Alice's notifications)
    await fetch(`${baseUrl}/api/tickets/${ticketB.id}/comments`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${agentToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ body: 'BOB_PRIVATE_AGENT_REPLY', isInternal: false })
    });

    // Explicit ticket notification for Bob's ticket
    await query(
      `INSERT INTO notifications (id, ticket_id, channel, severity, title, message, created_at, updated_at)
       VALUES ($1, $2, 'system', 'Info', 'BOB_EXPLICIT_NOTIF', 'Private update for Bob', $3, $3)`,
      [crypto.randomUUID(), ticketB.id, new Date().toISOString()]
    );

    // Global advisory broadcast from Admin (visible to all authenticated users)
    const bcRes = await fetch(`${baseUrl}/api/incidents/broadcast`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        title: 'Scheduled VPN Maintenance',
        message: 'Brief 5-minute maintenance window at 02:00 UTC.',
        severity: 'Info'
      })
    });
    assert.equal(bcRes.status, 201);

    const notifRes = await fetch(`${baseUrl}/api/notifications`, {
      headers: { Authorization: `Bearer ${empAToken}` }
    });
    assert.equal(notifRes.status, 200);
    const notifJson = await notifRes.json();
    const serialized = JSON.stringify(notifJson);

    assert.ok(serialized.includes('Scheduled VPN Maintenance'));
    assert.ok(serialized.includes('Checking VPN gateway logs now.'));
    assert.ok(!serialized.includes('SECRET_INTERNAL_AGENT_DIAGNOSTIC'));
    assert.ok(!serialized.includes('BOB_PRIVATE_AGENT_REPLY'));
    assert.ok(!serialized.includes('BOB_EXPLICIT_NOTIF'));
  });

  await t.test('Employee A CANNOT replay Employee B Idempotency-Key on /api/tickets/extract', async () => {
    const sharedKey = 'idem-bob-secret-12345';
    await query('UPDATE tickets SET idempotency_key = $1 WHERE id = $2', [sharedKey, ticketB.id]);

    const res = await fetch(`${baseUrl}/api/tickets/extract`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${empAToken}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': sharedKey
      },
      body: JSON.stringify({ transcript: 'My email is broken please help.' })
    });
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.ok(!JSON.stringify(body).includes(ticketB.ticket_number));
  });

  await t.test('Employee A CANNOT access admin or agent APIs (403)', async () => {
    const forbiddenChecks = [
      { method: 'GET', path: '/api/analytics' },
      { method: 'GET', path: '/api/audit-logs' },
      { method: 'GET', path: '/api/history' },
      { method: 'GET', path: '/api/incidents/clusters' },
      {
        method: 'POST',
        path: '/api/incidents/broadcast',
        body: { title: 'Fake Outage', message: 'Trying to publish a fake outage banner.', severity: 'Critical' }
      },
      {
        method: 'POST',
        path: '/api/runbooks/execute',
        body: { ticketId: ticketA.id, runbookAction: 'flush_dns_vpn' }
      },
      { method: 'POST', path: `/api/tickets/${ticketA.id}/generate-reply` }
    ];

    for (const check of forbiddenChecks) {
      const res = await fetch(`${baseUrl}${check.path}`, {
        method: check.method,
        headers: {
          Authorization: `Bearer ${empAToken}`,
          ...(check.body ? { 'Content-Type': 'application/json' } : {})
        },
        body: check.body ? JSON.stringify(check.body) : undefined
      });
      assert.equal(res.status, 403, `Expected 403 for employee on ${check.method} ${check.path}, got ${res.status}`);
    }
  });

  await t.test('Agent and Admin permissions remain unchanged', async () => {
    const agentClusters = await fetch(`${baseUrl}/api/incidents/clusters`, {
      headers: { Authorization: `Bearer ${agentToken}` }
    });
    assert.equal(agentClusters.status, 200);

    const agentUpdate = await fetch(`${baseUrl}/api/tickets/${ticketA.id}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${agentToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ status: 'In Progress', status_note: 'Investigating gateway' })
    });
    assert.equal(agentUpdate.status, 200);

    const agentReplyGen = await fetch(`${baseUrl}/api/tickets/${ticketA.id}/generate-reply`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}` }
    });
    assert.equal(agentReplyGen.status, 200);

    const adminAnalytics = await fetch(`${baseUrl}/api/analytics`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(adminAnalytics.status, 200);

    const adminAudits = await fetch(`${baseUrl}/api/audit-logs`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(adminAudits.status, 200);
  });
});
