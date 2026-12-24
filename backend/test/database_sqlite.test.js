const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

// Isolated temporary SQLite database — NEVER touches backend/data/smartdesk.db or legacy files
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartdesk-sqlite-test-'));
const tmpDbPath = path.join(tmpDir, 'test_smartdesk.db');
process.env.DB_CLIENT = 'sqlite';
process.env.SQLITE_DB_PATH = tmpDbPath;
process.env.BCRYPT_ROUNDS = '4'; // fast hashing for tests only
process.env.NODE_ENV = 'test';

const { getDbClient, getSqliteDb, query, withTransaction, checkHealth, closePool } = require('../db/pool');
const {
  registerUser,
  loginUser,
  verifySessionToken,
  revokeSessionToken
} = require('../services/authService');
const {
  createTicket,
  listTickets,
  getTicketDetailsWithHistory,
  updateTicketWithLifecycle,
  addTicketComment,
  assignTicket,
  archiveTicket
} = require('../db/repositories/ticketRepo');
const { getAnalyticsSummary } = require('../services/analyticsService');
const { createApp } = require('../server');

test('Unified SQLite Database — Schema, CRUD, Relationships, Transactions, Auth & Ownership', async (t) => {
  let emp1;
  let emp2;
  let agent;
  let admin;
  let emp1Token;
  let agentToken;
  let adminToken;
  let ticket1;
  let ticket2;
  let server;
  let baseUrl;

  t.before(async () => {
    assert.equal(getDbClient(), 'sqlite');
    getSqliteDb(); // initialize schema & seed roles

    const app = createApp();
    server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  t.after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await closePool();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (_) {}
  });

  await t.test('creates all normalized tables with foreign keys enabled and seeds roles', async () => {
    const tablesRes = await query("SELECT name FROM sqlite_master WHERE type='table'");
    const tables = new Set(tablesRes.rows.map((r) => r.name));
    const expected = [
      'schema_migrations',
      'roles',
      'users',
      'sessions',
      'transcripts',
      'incidents',
      'incident_tickets',
      'tickets',
      'ticket_comments',
      'ticket_assignments',
      'sla_records',
      'sla_events',
      'ticket_status_history',
      'runbook_executions',
      'audit_logs',
      'notifications'
    ];
    for (const tbl of expected) {
      assert.ok(tables.has(tbl), `Missing table: ${tbl}`);
    }

    const fkRes = await query('PRAGMA foreign_keys');
    assert.equal(fkRes.rows[0].foreign_keys, 1);

    const roleRes = await query('SELECT name FROM roles ORDER BY name ASC');
    assert.deepEqual(roleRes.rows.map((r) => r.name), ['admin', 'agent', 'employee']);
  });

  await t.test('enforces foreign key constraints on tickets.requester_id', async () => {
    await assert.rejects(
      () =>
        query(
          `INSERT INTO tickets (id, ticket_number, requester_id, title, description, category, priority, status)
           VALUES ($1, $2, $3, $4, $5, 'Networking', 'High', 'Open')`,
          [crypto.randomUUID(), 'SMD-FK-TEST-1', 'non-existent-user-id', 'FK Test', 'Testing FK', ]
        ),
      (err) => err.code === '23503'
    );
  });

  await t.test('auth: registers users as employee, prevents duplicates, hashes passwords, manages sessions', async () => {
    emp1 = await registerUser({
      email: 'alice@smartdesk.test',
      password: 'Password123!',
      fullName: 'Alice Employee',
      department: 'Engineering'
    });
    assert.equal(emp1.role, 'employee');

    emp2 = await registerUser({
      email: 'bob@smartdesk.test',
      password: 'Password123!',
      fullName: 'Bob Employee',
      department: 'Sales'
    });
    assert.equal(emp2.role, 'employee');

    await assert.rejects(
      () => registerUser({ email: 'alice@smartdesk.test', password: 'Password123!', fullName: 'Dup' }),
      (err) => err.statusCode === 409
    );

    // Promote agent and admin directly in DB (as documented)
    agent = await registerUser({
      email: 'agent@smartdesk.test',
      password: 'Password123!',
      fullName: 'Devon Agent',
      department: 'IT Support'
    });
    await query("UPDATE users SET role_id = (SELECT id FROM roles WHERE name = 'agent') WHERE id = $1", [agent.id]);

    admin = await registerUser({
      email: 'admin@smartdesk.test',
      password: 'Password123!',
      fullName: 'Elena Admin',
      department: 'SRE'
    });
    await query("UPDATE users SET role_id = (SELECT id FROM roles WHERE name = 'admin') WHERE id = $1", [admin.id]);

    // Invalid password fails
    await assert.rejects(
      () => loginUser({ email: 'alice@smartdesk.test', password: 'WrongPassword!' }),
      (err) => err.statusCode === 401
    );

    // Valid logins succeed
    const emp1Login = await loginUser({ email: 'alice@smartdesk.test', password: 'Password123!' });
    emp1Token = emp1Login.session.token;
    assert.ok(emp1Token.length >= 40);

    const agentLogin = await loginUser({ email: 'agent@smartdesk.test', password: 'Password123!' });
    agentToken = agentLogin.session.token;
    assert.equal(agentLogin.user.role, 'agent');

    const adminLogin = await loginUser({ email: 'admin@smartdesk.test', password: 'Password123!' });
    adminToken = adminLogin.session.token;
    assert.equal(adminLogin.user.role, 'admin');

    const verified = await verifySessionToken(emp1Token);
    assert.equal(verified.user.id, emp1.id);

    // Logout revokes session
    const tempLogin = await loginUser({ email: 'bob@smartdesk.test', password: 'Password123!' });
    assert.ok(await verifySessionToken(tempLogin.session.token));
    assert.equal(await revokeSessionToken(tempLogin.session.token), true);
    assert.equal(await verifySessionToken(tempLogin.session.token), null);

    // Expired session rejected
    const expiredLogin = await loginUser({ email: 'bob@smartdesk.test', password: 'Password123!' });
    await query('UPDATE sessions SET expires_at = $1 WHERE user_id = $2', ['2020-01-01T00:00:00.000Z', emp2.id]);
    assert.equal(await verifySessionToken(expiredLogin.session.token), null);
  });

  await t.test('ticket CRUD, PII redaction, relationships, SLA events & lifecycle', async () => {
    ticket1 = await createTicket({
      requesterId: emp1.id,
      requesterName: emp1.fullName,
      requesterEmail: emp1.email,
      title: 'VPN drops with password is TopSecretValue99!',
      description: 'GlobalProtect keeps disconnecting. Contact alice@smartdesk.test',
      category: 'Networking',
      priority: 'High',
      canAutoResolve: true,
      runbookAction: 'flush_dns_vpn',
      actorId: emp1.id,
      actorLabel: emp1.fullName
    });
    assert.ok(ticket1.ticket_number.startsWith('SMD-'));
    assert.ok(!ticket1.title.includes('TopSecretValue99!'));
    assert.ok(!ticket1.description.includes('alice@smartdesk.test'));
    assert.ok(ticket1.sla_due_at);

    ticket2 = await createTicket({
      requesterId: emp2.id,
      requesterName: emp2.fullName,
      requesterEmail: emp2.email,
      title: 'VPN gateway timeout in EMEA',
      description: 'Another VPN timeout report on the London gateway.',
      category: 'Networking',
      priority: 'Critical',
      actorId: emp2.id,
      actorLabel: emp2.fullName
    });

    // Public comment from agent records first_response SLA event
    const comment = await addTicketComment(ticket1.id, {
      author: { ...agent, role: 'agent' },
      body: 'Looking into this now. Do not share pwd=AnotherSecret!',
      isInternal: false
    });
    assert.ok(!comment.body.includes('AnotherSecret!'));

    // Internal note hidden from employee view
    await addTicketComment(ticket1.id, {
      author: { ...agent, role: 'agent' },
      body: 'Internal engineering note',
      isInternal: true
    });

    // Assignment updates current assignment history
    const assigned = await assignTicket(ticket1.id, {
      assignedTeam: 'Networking Team',
      assignedUserId: agent.id,
      reason: 'Tier 2 escalation',
      actor: { ...agent, role: 'agent' }
    });
    assert.equal(assigned.assigned_agent_id, agent.id);

    // Status Pending pauses SLA, priority change recalculates SLA
    const paused = await updateTicketWithLifecycle(
      ticket1.id,
      { status: 'Pending', priority: 'Critical' },
      { actor: { ...agent, role: 'agent' }, statusNote: 'Waiting for client logs' }
    );
    assert.equal(paused.status, 'Pending');
    assert.equal(paused.priority, 'Critical');
    assert.ok(paused.sla_paused_at);

    // Resuming leaves Pending
    const resumed = await updateTicketWithLifecycle(
      ticket1.id,
      { status: 'In Progress' },
      { actor: { ...agent, role: 'agent' }, statusNote: 'Logs received' }
    );
    assert.equal(resumed.sla_paused_at, null);

    // Employee view excludes internal notes; agent view includes them
    const empDetails = await getTicketDetailsWithHistory(ticket1.id, { includeInternalComments: false });
    assert.equal(empDetails.comments.length, 1);
    assert.ok(empDetails.slaEvents.length >= 4);
    assert.ok(empDetails.statusHistory.length >= 3);
    assert.ok(empDetails.assignments.length >= 2);
    assert.ok(empDetails.auditLogs.length >= 4);

    const agentDetails = await getTicketDetailsWithHistory(ticket1.id, { includeInternalComments: true });
    assert.equal(agentDetails.comments.length, 2);
  });

  await t.test('transaction rollback reverts all writes atomically on error', async () => {
    const beforeCount = Number((await query('SELECT COUNT(*) AS c FROM tickets')).rows[0].c);
    await assert.rejects(async () => {
      await withTransaction(async (client) => {
        await client.query(
          `INSERT INTO tickets (id, ticket_number, requester_id, title, description, category, priority, status)
           VALUES ($1, $2, $3, 'Should Rollback', 'Temp row', 'Hardware', 'Medium', 'Open')`,
          [crypto.randomUUID(), 'SMD-ROLLBACK-001', emp1.id]
        );
        throw new Error('Forced failure to test rollback');
      });
    }, /Forced failure/);
    const afterCount = Number((await query('SELECT COUNT(*) AS c FROM tickets')).rows[0].c);
    assert.equal(afterCount, beforeCount);
  });

  await t.test('enforces ownership & RBAC via repository and HTTP endpoints', async () => {
    // Repository scoping
    const emp1List = await listTickets({ user: { id: emp1.id, role: 'employee' } });
    assert.equal(emp1List.total, 1);
    assert.equal(emp1List.tickets[0].id, ticket1.id);

    const agentList = await listTickets({ user: { id: agent.id, role: 'agent' } });
    assert.equal(agentList.total, 2);

    // HTTP health check
    const health = await checkHealth();
    assert.equal(health.ok, true);
    assert.equal(health.client, 'sqlite');

    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.dbClient, 'sqlite');
    assert.equal(healthJson.database, 'connected');

    // Employee sees ONLY own ticket via HTTP
    const listRes = await fetch(`${baseUrl}/api/tickets`, {
      headers: { Authorization: `Bearer ${emp1Token}` }
    });
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.total, 1);
    assert.equal(listJson.tickets[0].id, ticket1.id);

    // Employee CANNOT read Bob's ticket (403)
    const forbidRes = await fetch(`${baseUrl}/api/tickets/${ticket2.id}`, {
      headers: { Authorization: `Bearer ${emp1Token}` }
    });
    assert.equal(forbidRes.status, 403);

    // Employee CANNOT modify even own ticket (403)
    const forbidPut = await fetch(`${baseUrl}/api/tickets/${ticket1.id}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${emp1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ priority: 'Critical' })
    });
    assert.equal(forbidPut.status, 403);

    // Incident clustering persists incidents & incident_tickets rows
    const incRes = await fetch(`${baseUrl}/api/incidents/clusters?windowMinutes=60`, {
      headers: { Authorization: `Bearer ${agentToken}` }
    });
    assert.equal(incRes.status, 200);
    const incJson = await incRes.json();
    assert.ok(incJson.outages_detected >= 1);
    const incGroupCount = Number((await query('SELECT COUNT(*) AS c FROM incident_tickets')).rows[0].c);
    assert.equal(incGroupCount, 2);

    // Runbook execution stores runbook_executions log
    const rbRes = await fetch(`${baseUrl}/api/runbooks/execute`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticketId: ticket1.id, runbookAction: 'flush_dns_vpn' })
    });
    assert.equal(rbRes.status, 200);
    const rbJson = await rbRes.json();
    assert.equal(rbJson.executionMode, 'simulated');
    const rbCount = Number((await query('SELECT COUNT(*) AS c FROM runbook_executions')).rows[0].c);
    assert.equal(rbCount, 1);

    // Broadcast stores notification
    const bcRes = await fetch(`${baseUrl}/api/incidents/broadcast`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'VPN Gateway Advisory',
        message: 'Investigating intermittent drops on the EMEA gateway.',
        severity: 'High'
      })
    });
    assert.equal(bcRes.status, 201);
    const notifCount = Number((await query('SELECT COUNT(*) AS c FROM notifications')).rows[0].c);
    assert.equal(notifCount, 1);

    // Analytics computes real metrics from SQLite
    const analytics = await getAnalyticsSummary();
    assert.equal(analytics.total_tickets, 2);
    assert.equal(analytics.autonomous_resolutions, 1);
    assert.equal(analytics.autonomous_rate_percent, 50);
    assert.equal(analytics.runbook_stats.length, 1);

    // Admin archives ticket (soft delete preserves audit trail)
    const delRes = await fetch(`${baseUrl}/api/tickets/${ticket2.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(delRes.status, 200);
    const archivedCheck = await archiveTicket(ticket1.id, { actor: { ...admin, role: 'admin' } });
    assert.equal(archivedCheck.mode, 'archived');

    const remainingActive = await listTickets({ user: { id: admin.id, role: 'admin' } });
    assert.equal(remainingActive.total, 0);
  });
});
