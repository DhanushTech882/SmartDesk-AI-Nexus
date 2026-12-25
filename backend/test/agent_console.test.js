const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Isolated temporary SQLite database — NEVER touches backend/data/smartdesk.db
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartdesk-agent-console-test-'));
const tmpDbPath = path.join(tmpDir, 'test_agent_console.db');
process.env.DB_CLIENT = 'sqlite';
process.env.SQLITE_DB_PATH = tmpDbPath;
process.env.BCRYPT_ROUNDS = '4';
process.env.NODE_ENV = 'test';

const { getSqliteDb, query, closePool } = require('../db/pool');
const { registerUser, loginUser } = require('../services/authService');
const { createApp } = require('../server');

test('Agent Console — Workflows, Assignment Validation & RBAC', async (t) => {
  let server;
  let baseUrl;
  let emp;
  let agent1;
  let agent2;
  let admin;
  let empToken;
  let agent1Token;
  let adminToken;
  let ticket;

  t.before(async () => {
    getSqliteDb();

    emp = await registerUser({
      email: 'console.emp@smartdesk.test',
      password: 'Password123!',
      fullName: 'Console Employee',
      department: 'Sales'
    });
    agent1 = await registerUser({
      email: 'console.agent1@smartdesk.test',
      password: 'Password123!',
      fullName: 'Agent One',
      department: 'IT Support'
    });
    await query("UPDATE users SET role_id = (SELECT id FROM roles WHERE name = 'agent') WHERE id = $1", [agent1.id]);

    agent2 = await registerUser({
      email: 'console.agent2@smartdesk.test',
      password: 'Password123!',
      fullName: 'Agent Two',
      department: 'Networking'
    });
    await query("UPDATE users SET role_id = (SELECT id FROM roles WHERE name = 'agent') WHERE id = $1", [agent2.id]);

    admin = await registerUser({
      email: 'console.admin@smartdesk.test',
      password: 'Password123!',
      fullName: 'Console Admin',
      department: 'SRE'
    });
    await query("UPDATE users SET role_id = (SELECT id FROM roles WHERE name = 'admin') WHERE id = $1", [admin.id]);

    empToken = (await loginUser({ email: emp.email, password: 'Password123!' })).session.token;
    agent1Token = (await loginUser({ email: agent1.email, password: 'Password123!' })).session.token;
    adminToken = (await loginUser({ email: admin.email, password: 'Password123!' })).session.token;

    const app = createApp();
    server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    const createRes = await fetch(`${baseUrl}/api/tickets`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${empToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        title: 'VPN drops on office WiFi',
        description: 'GlobalProtect keeps disconnecting every 10 minutes.',
        category: 'Networking',
        priority: 'Medium'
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

  await t.test('GET /api/agents lists only active agent/admin users with safe fields and blocks employees', async () => {
    const unauth = await fetch(`${baseUrl}/api/agents`);
    assert.equal(unauth.status, 401);

    const empBlocked = await fetch(`${baseUrl}/api/agents`, {
      headers: { Authorization: `Bearer ${empToken}` }
    });
    assert.equal(empBlocked.status, 403);

    const res = await fetch(`${baseUrl}/api/agents`, {
      headers: { Authorization: `Bearer ${agent1Token}` }
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.agents.length, 3); // agent1, agent2, admin (NOT emp)
    assert.ok(!data.agents.some((a) => a.id === emp.id));
    for (const a of data.agents) {
      assert.equal('password_hash' in a, false);
      assert.ok(a.role === 'agent' || a.role === 'admin');
    }

    const adminRes = await fetch(`${baseUrl}/api/agents`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(adminRes.status, 200);
  });

  await t.test('ticket assignment allows active agent/admin, rejects employee/nonexistent user, and blocks employees', async () => {
    const empAssign = await fetch(`${baseUrl}/api/tickets/${ticket.id}/assign`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${empToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ assignedTeam: 'Networking Team', assignedUserId: agent2.id })
    });
    assert.equal(empAssign.status, 403);

    // Reject assigning to an employee account
    const badEmpTarget = await fetch(`${baseUrl}/api/tickets/${ticket.id}/assign`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agent1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ assignedTeam: 'Networking Team', assignedUserId: emp.id })
    });
    assert.equal(badEmpTarget.status, 400);

    // Reject assigning to nonexistent user
    const badMissingTarget = await fetch(`${baseUrl}/api/tickets/${ticket.id}/assign`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agent1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assignedTeam: 'Networking Team',
        assignedUserId: '00000000-0000-4000-8000-000000000001'
      })
    });
    assert.equal(badMissingTarget.status, 400);

    // Valid assignment to agent2
    const okRes = await fetch(`${baseUrl}/api/tickets/${ticket.id}/assign`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agent1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assignedTeam: 'Networking Team',
        assignedUserId: agent2.id,
        reason: 'Escalated to Network Lead'
      })
    });
    assert.equal(okRes.status, 200);
    const assignedTicket = (await okRes.json()).ticket;
    assert.equal(assignedTicket.assigned_team, 'Networking Team');
    assert.equal(assignedTicket.assigned_agent_id, agent2.id);
    assert.equal(assignedTicket.assigned_agent_name, 'Agent Two');
  });

  await t.test('priority change recalculates SLA target and records priority_recalculated event', async () => {
    const beforeDueMs = new Date(ticket.sla_due_at).getTime();

    const empUpdate = await fetch(`${baseUrl}/api/tickets/${ticket.id}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${empToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ priority: 'Critical' })
    });
    assert.equal(empUpdate.status, 403);

    const res = await fetch(`${baseUrl}/api/tickets/${ticket.id}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${agent1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ priority: 'Critical', status_note: 'Multiple branch users impacted' })
    });
    assert.equal(res.status, 200);
    const updated = (await res.json()).ticket;
    assert.equal(updated.priority, 'Critical');
    assert.ok(new Date(updated.sla_due_at).getTime() < beforeDueMs, 'Critical SLA due should be earlier than Medium');

    const events = await query(
      "SELECT event_type FROM sla_events WHERE ticket_id = $1 AND event_type = 'priority_recalculated'",
      [ticket.id]
    );
    assert.equal(events.rowCount, 1);
  });

  await t.test('status transitions pause/resume SLA and resolution stores resolution_notes', async () => {
    // Open -> Pending (pauses SLA)
    const pendingRes = await fetch(`${baseUrl}/api/tickets/${ticket.id}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${agent1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'Pending', status_note: 'Awaiting client logs' })
    });
    assert.equal(pendingRes.status, 200);
    assert.ok((await pendingRes.json()).ticket.sla_paused_at);

    // Pending -> In Progress (resumes SLA)
    const progRes = await fetch(`${baseUrl}/api/tickets/${ticket.id}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${agent1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'In Progress', status_note: 'Logs received' })
    });
    assert.equal(progRes.status, 200);
    assert.equal((await progRes.json()).ticket.sla_paused_at, null);

    // In Progress -> Resolved with resolution_notes
    const resolveRes = await fetch(`${baseUrl}/api/tickets/${ticket.id}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${agent1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        status: 'Resolved',
        status_note: 'Gateway tunnel rebuilt',
        resolution_notes: 'Cleared stale VPN leases and rotated gateway certificate.'
      })
    });
    assert.equal(resolveRes.status, 200);
    const resolved = (await resolveRes.json()).ticket;
    assert.equal(resolved.status, 'Resolved');
    assert.ok(resolved.sla_resolved_at);
    assert.equal(resolved.resolution_notes, 'Cleared stale VPN leases and rotated gateway certificate.');
  });

  await t.test('internal notes are visible to agents/admins and strictly hidden from employees', async () => {
    const intRes = await fetch(`${baseUrl}/api/tickets/${ticket.id}/comments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agent1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'TOP_SECRET_AGENT_DIAGNOSTIC', isInternal: true })
    });
    assert.equal(intRes.status, 201);
    assert.equal((await intRes.json()).comment.is_internal, true);

    const pubRes = await fetch(`${baseUrl}/api/tickets/${ticket.id}/comments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agent1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'Please reconnect your VPN and confirm.', isInternal: false })
    });
    assert.equal(pubRes.status, 201);
    assert.equal((await pubRes.json()).comment.is_internal, false);

    // Agent sees BOTH
    const agentDetail = await fetch(`${baseUrl}/api/tickets/${ticket.id}`, {
      headers: { Authorization: `Bearer ${agent1Token}` }
    });
    assert.equal(agentDetail.status, 200);
    const agentJson = await agentDetail.json();
    assert.equal(agentJson.comments.length, 2);
    assert.ok(agentJson.comments.some((c) => c.is_internal && c.body.includes('TOP_SECRET_AGENT_DIAGNOSTIC')));

    // Employee sees ONLY public reply (never internal note or INTERNAL_NOTE_ADDED audit)
    const empDetail = await fetch(`${baseUrl}/api/tickets/${ticket.id}`, {
      headers: { Authorization: `Bearer ${empToken}` }
    });
    assert.equal(empDetail.status, 200);
    const empJson = await empDetail.json();
    assert.equal(empJson.comments.length, 1);
    assert.ok(!JSON.stringify(empJson).includes('TOP_SECRET_AGENT_DIAGNOSTIC'));
    assert.ok(!empJson.auditLogs.some((a) => a.action === 'INTERNAL_NOTE_ADDED'));

    // Employee notifications also exclude internal note
    const empNotifs = await fetch(`${baseUrl}/api/notifications`, {
      headers: { Authorization: `Bearer ${empToken}` }
    });
    assert.equal(empNotifs.status, 200);
    const notifText = JSON.stringify(await empNotifs.json());
    assert.ok(notifText.includes('Please reconnect your VPN and confirm.'));
    assert.ok(!notifText.includes('TOP_SECRET_AGENT_DIAGNOSTIC'));
  });

  await t.test('generate-reply Executive Status Update reflects latest persisted status and accurate UTC/IST labels', async () => {
    const replyRes = await fetch(`${baseUrl}/api/tickets/${ticket.id}/generate-reply`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agent1Token}` }
    });
    assert.equal(replyRes.status, 200);
    const data = await replyRes.json();
    const execReply = data.replies.find((r) => r.tone === 'Executive Status Update');
    assert.ok(execReply, 'Executive Status Update template should be present');
    assert.ok(execReply.content.includes('currently "Resolved"'), `Expected latest status in: ${execReply.content}`);
    assert.match(execReply.content, /\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC \(\d{4}-\d{2}-\d{2} \d{2}:\d{2} IST\)/);
    assert.ok(!execReply.content.includes('GMT+'), `Should not expose raw JS Date.toString(): ${execReply.content}`);
  });
});
