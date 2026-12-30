const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const TEST_DB_URL = process.env.TEST_DATABASE_URL || '';

if (!TEST_DB_URL) {
  test('PostgreSQL Phase 2 Runtime Integration Suite', { skip: 'TEST_DATABASE_URL is not set; skipping PostgreSQL runtime tests.' }, () => {});
} else {
  process.env.DB_CLIENT = 'postgres';
  process.env.DATABASE_URL = TEST_DB_URL;
  process.env.BCRYPT_ROUNDS = '4';
  process.env.NODE_ENV = 'test';

  const { getDbClient, getPool, query, withTransaction, checkHealth, closePool } = require('../db/pool');
  const { bootstrapAdmin } = require('../db/bootstrapAdmin');
  const { registerUser, loginUser, verifySessionToken, revokeSessionToken } = require('../services/authService');
  const { setMailTransport } = require('../services/emailService');
  const { createApp } = require('../server');

  const runTag = crypto.randomBytes(4).toString('hex');
  const emails = {
    admin: `admin-${runTag}@pg-phase2.test`,
    agent: `agent-${runTag}@pg-phase2.test`,
    empA: `empa-${runTag}@pg-phase2.test`,
    empB: `empb-${runTag}@pg-phase2.test`
  };
  const strongAdminPwd = 'Pg!Audit#Strong2026';
  const testPwd = 'PgTest!Pass123';

  const created = {
    userIds: [],
    ticketIds: [],
    transcriptIds: [],
    notificationIds: [],
    incidentKeys: []
  };

  function cookieOf(res) {
    const list = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
    const hit = list.find((c) => c.startsWith('sd_session='));
    return hit ? hit.split(';')[0] : null;
  }

  test('PostgreSQL Phase 2 Runtime Integration Suite', async (t) => {
    let server;
    let baseUrl;
    let admin;
    let agent;
    let empA;
    let empB;
    let adminToken;
    let agentToken;
    let empAToken;
    let empBToken;
    let ticketA;
    let ticketB;
    let ticketRunbook;
    let ticketBreach;
    let createdAdminViaBootstrap = false;

    t.before(async () => {
      assert.equal(getDbClient(), 'postgres');
      const app = createApp();
      server = await new Promise((resolve) => {
        const s = app.listen(0, () => resolve(s));
      });
      baseUrl = `http://127.0.0.1:${server.address().port}`;
    });

    t.after(async () => {
      try {
        // Delete ONLY records created by this test run (never truncate tables)
        if (created.ticketIds.length > 0) {
          await query('DELETE FROM audit_logs WHERE ticket_id = ANY($1::uuid[])', [created.ticketIds]);
          await query('DELETE FROM notifications WHERE ticket_id = ANY($1::uuid[])', [created.ticketIds]);
          await query('DELETE FROM tickets WHERE id = ANY($1::uuid[])', [created.ticketIds]);
        }
        if (created.notificationIds.length > 0) {
          await query('DELETE FROM notifications WHERE id = ANY($1::uuid[])', [created.notificationIds]);
        }
        if (created.transcriptIds.length > 0) {
          await query('DELETE FROM transcripts WHERE id = ANY($1::uuid[])', [created.transcriptIds]);
        }
        if (created.incidentKeys.length > 0) {
          await query('DELETE FROM incidents WHERE incident_key = ANY($1::text[])', [created.incidentKeys]);
        }
        if (created.userIds.length > 0) {
          await query('DELETE FROM audit_logs WHERE actor_id = ANY($1::uuid[])', [created.userIds]);
          await query('DELETE FROM audit_logs WHERE metadata->>\'targetUserId\' = ANY($1::text[])', [created.userIds]);
          await query('DELETE FROM users WHERE id = ANY($1::uuid[])', [created.userIds]);
        }
        await query('DELETE FROM pending_registrations WHERE email_norm = ANY($1::text[])', [Object.values(emails)]);
        // Clean any cluster incidents created only by our test run's category volume if empty
        await query('DELETE FROM incidents i WHERE NOT EXISTS (SELECT 1 FROM incident_tickets it WHERE it.incident_id = i.id)');
      } catch (cleanupErr) {
        console.error('PG_TEST_CLEANUP_ERROR:', cleanupErr.message);
      } finally {
        setMailTransport(null);
        if (server) await new Promise((resolve) => server.close(resolve));
        await closePool();
      }
    });

    await t.test('1. Connection, pool lifecycle, UTC timezone, migrations & seeded roles', async () => {
      const health = await checkHealth();
      assert.equal(health.ok, true);
      assert.equal(health.client, 'postgres');
      assert.ok(health.serverTimeUtc);

      const verRes = await query('SELECT version() AS v');
      assert.match(verRes.rows[0].v, /PostgreSQL (16|17)/i);

      const tzRes = await query('SHOW timezone');
      assert.equal(tzRes.rows[0].TimeZone, 'UTC');

      const migRes = await query('SELECT version FROM schema_migrations ORDER BY version ASC');
      const versions = migRes.rows.map((r) => r.version);
      assert.ok(versions.includes('001_initial_schema.sql'));
      assert.ok(versions.includes('002_seed_roles.sql'));
      assert.ok(versions.includes('003_incident_groups_and_sla_events.sql'));

      const roleRes = await query('SELECT name FROM roles ORDER BY name ASC');
      assert.deepEqual(roleRes.rows.map((r) => r.name), ['admin', 'agent', 'employee']);

      const pool = getPool();
      assert.ok(pool);
      const pooledClient = await pool.connect();
      try {
        const tz2 = await pooledClient.query('SHOW timezone');
        assert.equal(tz2.rows[0].TimeZone, 'UTC');
      } finally {
        pooledClient.release();
      }

      const httpHealth = await fetch(`${baseUrl}/api/health`);
      assert.equal(httpHealth.status, 200);
      const httpHealthJson = await httpHealth.json();
      assert.equal(httpHealthJson.dbClient, 'postgres');
      assert.equal(httpHealthJson.database, 'connected');
    });

    await t.test('2. Admin bootstrap, authentication, HTTP-only cookies, revocation & expiry', async () => {
      // Bootstrap initial admin (or create isolated test admin if DB already has one)
      try {
        admin = await bootstrapAdmin({
          env: {
            ADMIN_EMAIL: emails.admin,
            ADMIN_FULL_NAME: `PG Admin ${runTag}`,
            ADMIN_PASSWORD: strongAdminPwd,
            BCRYPT_ROUNDS: '4'
          }
        });
        createdAdminViaBootstrap = true;
      } catch (err) {
        if (err.statusCode === 409) {
          admin = await registerUser({ email: emails.admin, password: strongAdminPwd, fullName: `PG Admin ${runTag}`, department: 'SRE' });
          await query("UPDATE users SET role_id = (SELECT id FROM roles WHERE name = 'admin') WHERE id = $1", [admin.id]);
        } else {
          throw err;
        }
      }
      created.userIds.push(admin.id);
      assert.equal(admin.role, 'admin');

      if (createdAdminViaBootstrap) {
        // Verify second bootstrap is rejected on PostgreSQL
        await assert.rejects(
          () => bootstrapAdmin({
            env: {
              ADMIN_EMAIL: `dup-${emails.admin}`,
              ADMIN_FULL_NAME: 'Dup Admin',
              ADMIN_PASSWORD: strongAdminPwd,
              BCRYPT_ROUNDS: '4'
            }
          }),
          (err) => err.statusCode === 409
        );
      }

      // HTTP login + HttpOnly cookie check
      const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: emails.admin, password: strongAdminPwd })
      });
      assert.equal(loginRes.status, 200);
      const adminCookie = cookieOf(loginRes);
      assert.ok(adminCookie);
      assert.match(loginRes.headers.get('set-cookie') || '', /HttpOnly/i);

      const meRes = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: adminCookie } });
      assert.equal(meRes.status, 200);
      assert.equal((await meRes.json()).user.role, 'admin');

      // Invalid password -> 401
      const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: emails.admin, password: 'WrongPassword!' })
      });
      assert.equal(badLogin.status, 401);

      // Spoofed x-user-role header -> 401
      const spoofed = await fetch(`${baseUrl}/api/users`, {
        headers: { 'x-user-role': 'admin', 'x-user-id': admin.id }
      });
      assert.equal(spoofed.status, 401);

      // Register employee A, employee B, and agent via full OTP flow (public registration ignores spoofed role)
      const sentOtps = new Map();
      setMailTransport({
        sendMail: async (mail) => {
          const match = String(mail.text || '').match(/\b(\d{6})\b/);
          if (match) sentOtps.set(String(mail.to).toLowerCase(), match[1]);
          return { messageId: 'pg-mock' };
        }
      });

      const registerAndVerify = async ({ email, username, fullName, department, employeeCode, role }) => {
        const regRes = await fetch(`${baseUrl}/api/auth/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fullName,
            username,
            email,
            department,
            employeeCode,
            password: testPwd,
            confirmPassword: testPwd,
            ...(role ? { role } : {})
          })
        });
        assert.equal(regRes.status, 202);
        const otp = sentOtps.get(email.toLowerCase());
        assert.match(otp, /^\d{6}$/);
        const verRes = await fetch(`${baseUrl}/api/auth/verify-otp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, otp })
        });
        assert.equal(verRes.status, 201);
        return (await verRes.json()).user;
      };

      const numSuffix = String((parseInt(runTag.slice(0, 4), 16) % 8000) + 1000);
      empA = await registerAndVerify({
        email: emails.empA,
        username: `alice.${runTag}`,
        fullName: `Alice ${runTag}`,
        department: 'Engineering',
        employeeCode: `EMP-1${numSuffix}`,
        role: 'admin'
      });
      assert.equal(empA.role, 'employee');
      created.userIds.push(empA.id);

      // Duplicate username / email / employeeCode on PostgreSQL must return 409
      const dupPg = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fullName: 'Dup User',
          username: `ALICE.${runTag}`,
          email: `dup-${emails.empA}`,
          department: 'Engineering',
          employeeCode: `EMP-9${numSuffix}`,
          password: testPwd,
          confirmPassword: testPwd
        })
      });
      assert.equal(dupPg.status, 409);

      empB = await registerAndVerify({
        email: emails.empB,
        username: `bob.${runTag}`,
        fullName: `Bob ${runTag}`,
        department: 'Finance',
        employeeCode: `EMP-2${numSuffix}`
      });
      created.userIds.push(empB.id);

      agent = await registerAndVerify({
        email: emails.agent,
        username: `devon.${runTag}`,
        fullName: `Devon ${runTag}`,
        department: 'IT Support',
        employeeCode: `EMP-3${numSuffix}`
      });
      created.userIds.push(agent.id);
      setMailTransport(null);

      adminToken = (await loginUser({ email: emails.admin, password: strongAdminPwd })).session.token;
      agentToken = (await loginUser({ email: emails.agent, password: testPwd })).session.token;
      empAToken = (await loginUser({ email: emails.empA, password: testPwd })).session.token;
      empBToken = (await loginUser({ email: emails.empB, password: testPwd })).session.token;

      // Logout revokes session
      const tempLogin = await loginUser({ email: emails.empA, password: testPwd });
      assert.ok(await verifySessionToken(tempLogin.session.token));
      assert.equal(await revokeSessionToken(tempLogin.session.token), true);
      assert.equal(await verifySessionToken(tempLogin.session.token), null);

      // Expired session rejected
      const expLogin = await loginUser({ email: emails.empB, password: testPwd });
      await query("UPDATE sessions SET expires_at = '2020-01-01T00:00:00Z' WHERE user_id = $1 AND expires_at > NOW()", [empB.id]);
      assert.equal(await verifySessionToken(expLogin.session.token), null);
      empBToken = (await loginUser({ email: emails.empB, password: testPwd })).session.token;
    });

    await t.test('3. Admin user management, role changes, last-admin protection & account deactivation', async () => {
      // Employee cannot access /api/users or self-promote
      assert.equal((await fetch(`${baseUrl}/api/users`, { headers: { Authorization: `Bearer ${empAToken}` } })).status, 403);
      assert.equal(
        (await fetch(`${baseUrl}/api/users/${empA.id}/role`, {
          method: 'PATCH',
          headers: { Authorization: `Bearer ${empAToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ role: 'admin' })
        })).status,
        403
      );

      // GET /api/users safe projection + status=active filter
      const listRes = await fetch(`${baseUrl}/api/users?status=active&search=${runTag}`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.equal(listRes.status, 200);
      const listData = await listRes.json();
      assert.equal(listData.total, 4);
      for (const u of listData.users) {
        assert.equal('password_hash' in u, false);
        assert.equal('token_hash' in u, false);
      }

      // Invalid role -> 400
      assert.equal(
        (await fetch(`${baseUrl}/api/users/${agent.id}/role`, {
          method: 'PATCH',
          headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ role: 'superadmin' })
        })).status,
        400
      );

      // Promote Devon -> agent via API (takes effect immediately on existing session)
      const promRes = await fetch(`${baseUrl}/api/users/${agent.id}/role`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'agent' })
      });
      assert.equal(promRes.status, 200);
      assert.equal((await promRes.json()).user.role, 'agent');
      assert.equal((await fetch(`${baseUrl}/api/agents`, { headers: { Authorization: `Bearer ${agentToken}` } })).status, 200);

      // Last active admin protection (when this test bootstrapped the only admin)
      if (createdAdminViaBootstrap) {
        assert.equal(
          (await fetch(`${baseUrl}/api/users/${admin.id}/role`, {
            method: 'PATCH',
            headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ role: 'agent' })
          })).status,
          409
        );
      }
      // Self-deactivation always blocked
      assert.equal(
        (await fetch(`${baseUrl}/api/users/${admin.id}/status`, {
          method: 'PATCH',
          headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ isActive: false })
        })).status,
        409
      );

      // Deactivate empB -> revokes active session, shows in status=inactive, blocks login
      const deactRes = await fetch(`${baseUrl}/api/users/${empB.id}/status`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ isActive: false })
      });
      assert.equal(deactRes.status, 200);
      assert.ok((await deactRes.json()).sessionsRevoked >= 1);

      const inactiveRes = await fetch(`${baseUrl}/api/users?status=inactive&search=${runTag}`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.equal((await inactiveRes.json()).total, 1);
      assert.equal((await fetch(`${baseUrl}/api/auth/me`, { headers: { Authorization: `Bearer ${empBToken}` } })).status, 401);
      assert.equal(
        (await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: emails.empB, password: testPwd })
        })).status,
        401
      );

      // Reactivate empB & get fresh token
      const reactRes = await fetch(`${baseUrl}/api/users/${empB.id}/status`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ isActive: true })
      });
      assert.equal(reactRes.status, 200);
      empBToken = (await loginUser({ email: emails.empB, password: testPwd })).session.token;
    });

    await t.test('4. Tickets, assignment, comments, internal notes & status updates', async () => {
      const createA = await fetch(`${baseUrl}/api/tickets`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${empAToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: `PG VPN test ${runTag}`,
          description: 'My temporary password is secret value 99 and email alex dot kumar at example dot com.',
          category: 'Networking',
          priority: 'Medium',
          // Mass-assignment spoofing attempt
          requester_id: empB.id,
          status: 'Closed'
        })
      });
      assert.equal(createA.status, 201);
      ticketA = (await createA.json()).ticket;
      created.ticketIds.push(ticketA.id);
      assert.equal(ticketA.requester_id, empA.id);
      assert.equal(ticketA.status, 'Open');
      assert.ok(!ticketA.description.includes('secret'));
      assert.ok(!ticketA.description.includes('alex'));

      const createB = await fetch(`${baseUrl}/api/tickets`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${empBToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: `PG Bob private ${runTag}`,
          description: 'Bob confidential payroll ticket.',
          category: 'Accounts',
          priority: 'Low'
        })
      });
      assert.equal(createB.status, 201);
      ticketB = (await createB.json()).ticket;
      created.ticketIds.push(ticketB.id);

      // GET /api/agents excludes employees
      const agentsData = await (await fetch(`${baseUrl}/api/agents`, { headers: { Authorization: `Bearer ${agentToken}` } })).json();
      assert.ok(agentsData.agents.some((a) => a.id === agent.id));
      assert.ok(!agentsData.agents.some((a) => a.id === empA.id));

      // Assignment rejects employee target (400), accepts active agent (200)
      assert.equal(
        (await fetch(`${baseUrl}/api/tickets/${ticketA.id}/assign`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ assignedTeam: 'Networking Team', assignedUserId: empA.id })
        })).status,
        400
      );
      const assignRes = await fetch(`${baseUrl}/api/tickets/${ticketA.id}/assign`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ assignedTeam: 'Networking Team', assignedUserId: agent.id, reason: 'PG triage' })
      });
      assert.equal(assignRes.status, 200);
      assert.equal((await assignRes.json()).ticket.assigned_agent_id, agent.id);

      const assignRows = await query('SELECT is_current FROM ticket_assignments WHERE ticket_id = $1', [ticketA.id]);
      assert.equal(assignRows.rowCount, 2);
      assert.equal(assignRows.rows.filter((r) => r.is_current === true).length, 1);

      // Internal note + public reply
      const intRes = await fetch(`${baseUrl}/api/tickets/${ticketA.id}/comments`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: `PG_SECRET_INTERNAL_${runTag}`, isInternal: true })
      });
      assert.equal(intRes.status, 201);
      const pubRes = await fetch(`${baseUrl}/api/tickets/${ticketA.id}/comments`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: `PG_PUBLIC_REPLY_${runTag}`, isInternal: false })
      });
      assert.equal(pubRes.status, 201);

      // Employee suggestions & agent reply templates
      assert.equal((await fetch(`${baseUrl}/api/tickets/${ticketA.id}/suggestions`, { headers: { Authorization: `Bearer ${empAToken}` } })).status, 200);
      assert.equal((await fetch(`${baseUrl}/api/tickets/${ticketA.id}/generate-reply`, { method: 'POST', headers: { Authorization: `Bearer ${agentToken}` } })).status, 200);
    });

    await t.test('5. SLA lifecycle (create, recalc, pause, resume, breach, resolve), runbook & analytics', async () => {
      const initialSla = await query('SELECT response_breached, resolution_breached, resolution_due_at FROM sla_records WHERE ticket_id = $1', [ticketA.id]);
      assert.equal(initialSla.rowCount, 1);
      assert.equal(initialSla.rows[0].response_breached, false);
      assert.equal(initialSla.rows[0].resolution_breached, false);
      const initialDueMs = new Date(initialSla.rows[0].resolution_due_at).getTime();

      // Priority change Medium -> Critical recalculates SLA
      const prioRes = await fetch(`${baseUrl}/api/tickets/${ticketA.id}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ priority: 'Critical', status: 'Pending', status_note: 'Awaiting client logs' })
      });
      assert.equal(prioRes.status, 200);
      const pausedTicket = (await prioRes.json()).ticket;
      assert.ok(new Date(pausedTicket.sla_due_at).getTime() < initialDueMs);
      assert.ok(pausedTicket.sla_paused_at);

      await new Promise((r) => setTimeout(r, 1100));
      const resumeRes = await fetch(`${baseUrl}/api/tickets/${ticketA.id}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'In Progress', status_note: 'Logs received' })
      });
      assert.equal(resumeRes.status, 200);
      const resumed = (await resumeRes.json()).ticket;
      assert.equal(resumed.sla_paused_at, null);
      assert.ok(new Date(resumed.sla_due_at).getTime() > new Date(pausedTicket.sla_due_at).getTime());

      // Resolve ticket
      const resolveRes = await fetch(`${baseUrl}/api/tickets/${ticketA.id}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'Resolved', resolution_notes: 'VPN gateway stabilized.' })
      });
      assert.equal(resolveRes.status, 200);
      assert.ok((await resolveRes.json()).ticket.sla_resolved_at);

      // Runbook execution (simulated)
      const rbTicketRes = await fetch(`${baseUrl}/api/tickets`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${empAToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: `PG Runbook ${runTag}`, description: 'VPN flush test.', category: 'Networking', priority: 'High' })
      });
      ticketRunbook = (await rbTicketRes.json()).ticket;
      created.ticketIds.push(ticketRunbook.id);

      const rbRes = await fetch(`${baseUrl}/api/runbooks/execute`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticketId: ticketRunbook.id, runbookAction: 'flush_dns_vpn' })
      });
      assert.equal(rbRes.status, 200);
      assert.equal((await rbRes.json()).executionMode, 'simulated');

      // Backdated SLA breach detection
      const brRes = await fetch(`${baseUrl}/api/tickets`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${empAToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: `PG Breach ${runTag}`, description: 'SLA breach check.', category: 'Hardware', priority: 'High' })
      });
      ticketBreach = (await brRes.json()).ticket;
      created.ticketIds.push(ticketBreach.id);
      await query("UPDATE sla_records SET resolution_due_at = '2020-01-01T00:00:00Z' WHERE ticket_id = $1", [ticketBreach.id]);

      const analytics = await (await fetch(`${baseUrl}/api/analytics`, { headers: { Authorization: `Bearer ${adminToken}` } })).json();
      assert.equal(analytics.success, true);
      assert.ok(analytics.total_tickets >= 4);
      assert.ok(analytics.autonomous_resolutions >= 1);
      assert.ok(analytics.resolution_breached_count >= 1);
      assert.equal(typeof analytics.resolution_sla_compliance_rate, 'number');
    });

    await t.test('6. Notifications, audit logs, UUID validation & internal-note privacy', async () => {
      // Broadcast advisory
      const bcRes = await fetch(`${baseUrl}/api/incidents/broadcast`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: `PG Advisory ${runTag}`, message: 'Isolated PostgreSQL test advisory.', severity: 'Info' })
      });
      assert.equal(bcRes.status, 201);
      const bcId = (await bcRes.json()).alert.id;
      created.notificationIds.push(bcId);

      // Employee A cannot view Bob's ticket (403)
      assert.equal((await fetch(`${baseUrl}/api/tickets/${ticketB.id}`, { headers: { Authorization: `Bearer ${empAToken}` } })).status, 403);

      // Internal note hidden from Employee A detail & notifications
      const empDetail = await (await fetch(`${baseUrl}/api/tickets/${ticketA.id}`, { headers: { Authorization: `Bearer ${empAToken}` } })).json();
      assert.ok(!JSON.stringify(empDetail).includes(`PG_SECRET_INTERNAL_${runTag}`));
      assert.ok(JSON.stringify(empDetail).includes(`PG_PUBLIC_REPLY_${runTag}`));

      const empNotifs = await (await fetch(`${baseUrl}/api/notifications`, { headers: { Authorization: `Bearer ${empAToken}` } })).json();
      const notifStr = JSON.stringify(empNotifs);
      assert.ok(notifStr.includes(`PG Advisory ${runTag}`));
      assert.ok(notifStr.includes(`PG_PUBLIC_REPLY_${runTag}`));
      assert.ok(!notifStr.includes(`PG_SECRET_INTERNAL_${runTag}`));

      // Agent CAN view internal note
      const agentDetail = await (await fetch(`${baseUrl}/api/tickets/${ticketA.id}`, { headers: { Authorization: `Bearer ${agentToken}` } })).json();
      assert.ok(JSON.stringify(agentDetail).includes(`PG_SECRET_INTERNAL_${runTag}`));

      // Audit logs UUID validation (must return 400, NOT PostgreSQL 22P02 500)
      const badUuid = await fetch(`${baseUrl}/api/audit-logs?ticketId=not-a-uuid`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.equal(badUuid.status, 400);
      assert.equal((await badUuid.json()).error.code, 'VALIDATION_ERROR');

      const validAudit = await fetch(`${baseUrl}/api/audit-logs?ticketId=${ticketA.id}`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.equal(validAudit.status, 200);
      const validLogs = (await validAudit.json()).auditLogs;
      assert.ok(validLogs.length >= 4);
      assert.ok(validLogs.every((l) => l.ticket_id === ticketA.id));

      assert.equal((await fetch(`${baseUrl}/api/audit-logs`, { headers: { Authorization: `Bearer ${empAToken}` } })).status, 403);
    });

    await t.test('7. Transactions, foreign keys, unique constraints, JSONB & concurrency', async () => {
      // Atomic rollback
      const before = Number((await query('SELECT COUNT(*) AS c FROM tickets')).rows[0].c);
      await assert.rejects(
        () => withTransaction(async (client) => {
          await client.query(
            `INSERT INTO tickets (id, ticket_number, title, description, category, priority, status)
             VALUES ($1, $2, 'Rollback Test', 'Should revert', 'Networking', 'Low', 'Open')`,
            [crypto.randomUUID(), `SMD-RB-${runTag}`]
          );
          throw new Error('Forced PG rollback');
        }),
        /Forced PG rollback/
      );
      const after = Number((await query('SELECT COUNT(*) AS c FROM tickets')).rows[0].c);
      assert.equal(after, before);

      // Foreign key violation (23503)
      await assert.rejects(
        () => query(
          `INSERT INTO tickets (id, ticket_number, requester_id, title, description, category, priority, status)
           VALUES ($1, $2, $3, 'FK Test', 'Bad FK', 'Networking', 'Low', 'Open')`,
          [crypto.randomUUID(), `SMD-FK-${runTag}`, crypto.randomUUID()]
        ),
        (err) => err.code === '23503'
      );

      // Unique violation (23505)
      await assert.rejects(
        () => query(
          `INSERT INTO tickets (id, ticket_number, title, description, category, priority, status)
           VALUES ($1, $2, 'Dup Ticket', 'Dup number', 'Networking', 'Low', 'Open')`,
          [crypto.randomUUID(), ticketA.ticket_number]
        ),
        (err) => err.code === '23505'
      );

      // JSONB round-trip & audio_anonymized = FALSE on transcripts
      const trId = crypto.randomUUID();
      const sampleWords = [{ word: 'VPN', start: 0.1, end: 0.4 }, { word: '[REDACTED_PASSWORD]', start: 0.5, end: 1.0 }];
      await query(
        `INSERT INTO transcripts (id, user_id, file_name, audio_anonymized, raw_text, word_timestamps, redaction_stats, created_at, updated_at)
         VALUES ($1, $2, 'pg-jsonb.wav', FALSE, 'VPN [REDACTED_PASSWORD]', $3::jsonb, $4::jsonb, NOW(), NOW())`,
        [trId, empA.id, JSON.stringify(sampleWords), JSON.stringify({ password: 1 })]
      );
      created.transcriptIds.push(trId);
      const trRow = await query('SELECT audio_anonymized, word_timestamps, redaction_stats FROM transcripts WHERE id = $1', [trId]);
      assert.equal(trRow.rows[0].audio_anonymized, false);
      assert.deepEqual(trRow.rows[0].word_timestamps, sampleWords);
      assert.equal(trRow.rows[0].redaction_stats.password, 1);

      // Concurrent ticket creation (5 parallel requests)
      const concurrentResponses = await Promise.all(
        Array.from({ length: 5 }, (_, idx) =>
          fetch(`${baseUrl}/api/tickets`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${empAToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              title: `PG Concurrent ${runTag}-${idx}`,
              description: 'Testing parallel inserts on pg pool.',
              category: 'Application Support',
              priority: 'Low'
            })
          })
        )
      );
      for (const r of concurrentResponses) {
        assert.equal(r.status, 201);
        const body = await r.json();
        created.ticketIds.push(body.ticket.id);
      }

      // Outage Radar clustering persists incident & incident_tickets in PG
      const clusterRes = await fetch(`${baseUrl}/api/incidents/clusters?windowMinutes=60`, {
        headers: { Authorization: `Bearer ${agentToken}` }
      });
      assert.equal(clusterRes.status, 200);
      const clusterJson = await clusterRes.json();
      assert.ok(Array.isArray(clusterJson.clusters) && clusterJson.clusters.length >= 1);
    });
  });
}
