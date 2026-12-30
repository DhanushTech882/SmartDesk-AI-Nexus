const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Isolated temporary SQLite database — NEVER touches backend/data/smartdesk.db
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartdesk-admin-users-test-'));
const tmpDbPath = path.join(tmpDir, 'test_admin_users.db');
process.env.DB_CLIENT = 'sqlite';
process.env.SQLITE_DB_PATH = tmpDbPath;
process.env.BCRYPT_ROUNDS = '4';
process.env.NODE_ENV = 'test';

const { getSqliteDb, query, closePool } = require('../db/pool');
const { bootstrapAdmin } = require('../db/bootstrapAdmin');
const { registerUser, loginUser } = require('../services/authService');
const { createApp } = require('../server');

test('Admin User & Role Management — RBAC, Validation, Last-Admin Protection & Audit Logs', async (t) => {
  let server;
  let baseUrl;
  let admin1;
  let emp;
  let agent;
  let admin1Token;
  let empToken;
  let agentToken;

  t.before(async () => {
    getSqliteDb();

    admin1 = await bootstrapAdmin({
      env: {
        ADMIN_EMAIL: 'admin1@smartdesk.test',
        ADMIN_FULL_NAME: 'Primary Admin',
        ADMIN_PASSWORD: 'Admin!Strong#Pass2026',
        BCRYPT_ROUNDS: '4'
      }
    });

    emp = await registerUser({
      email: 'alice.emp@smartdesk.test',
      password: 'Password123!',
      fullName: 'Alice Employee',
      department: 'Finance',
      employeeCode: 'EMP-101'
    });

    agent = await registerUser({
      email: 'devon.agent@smartdesk.test',
      password: 'Password123!',
      fullName: 'Devon Agent',
      department: 'IT Support',
      employeeCode: 'EMP-202'
    });
    await query("UPDATE users SET role_id = (SELECT id FROM roles WHERE name = 'agent') WHERE id = $1", [agent.id]);

    admin1Token = (await loginUser({ email: admin1.email, password: 'Admin!Strong#Pass2026' })).session.token;
    empToken = (await loginUser({ email: emp.email, password: 'Password123!' })).session.token;
    agentToken = (await loginUser({ email: agent.email, password: 'Password123!' })).session.token;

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

  await t.test('blocks unauthenticated (401), employee (403), and agent (403) access including self-promotion', async () => {
    // Unauthenticated
    assert.equal((await fetch(`${baseUrl}/api/users`)).status, 401);
    assert.equal(
      (await fetch(`${baseUrl}/api/users/${emp.id}/role`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'admin' })
      })).status,
      401
    );

    // Employee attempting list & self-promotion
    assert.equal(
      (await fetch(`${baseUrl}/api/users`, { headers: { Authorization: `Bearer ${empToken}` } })).status,
      403
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/users/${emp.id}/role`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${empToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'admin' })
      })).status,
      403
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/users/${emp.id}/status`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${empToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ isActive: false })
      })).status,
      403
    );

    // Agent attempting list & self-promotion to admin
    assert.equal(
      (await fetch(`${baseUrl}/api/users`, { headers: { Authorization: `Bearer ${agentToken}` } })).status,
      403
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/users/${agent.id}/role`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'admin' })
      })).status,
      403
    );
  });

  await t.test('GET /api/users returns safe fields only (no password_hash/tokens), filters, and summary', async () => {
    const res = await fetch(`${baseUrl}/api/users`, {
      headers: { Authorization: `Bearer ${admin1Token}` }
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.total, 3);
    assert.equal(data.summary.total, 3);
    assert.equal(data.summary.admins, 1);
    assert.equal(data.summary.agents, 1);
    assert.equal(data.summary.employees, 1);
    assert.equal(data.summary.active, 3);

    for (const u of data.users) {
      assert.equal('password_hash' in u, false);
      assert.equal('password' in u, false);
      assert.equal('token_hash' in u, false);
      assert.equal('sessions' in u, false);
    }

    // Filter by role
    const agentRes = await fetch(`${baseUrl}/api/users?role=agent`, {
      headers: { Authorization: `Bearer ${admin1Token}` }
    });
    const agentData = await agentRes.json();
    assert.equal(agentData.total, 1);
    assert.equal(agentData.users[0].id, agent.id);

    // Search by employee code
    const searchRes = await fetch(`${baseUrl}/api/users?search=EMP-101`, {
      headers: { Authorization: `Bearer ${admin1Token}` }
    });
    const searchData = await searchRes.json();
    assert.equal(searchData.total, 1);
    assert.equal(searchData.users[0].id, emp.id);
  });

  await t.test('validates user UUID, role allowlist, and missing user', async () => {
    const badUuid = await fetch(`${baseUrl}/api/users/not-a-uuid/role`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'agent' })
    });
    assert.equal(badUuid.status, 400);

    const badRole = await fetch(`${baseUrl}/api/users/${emp.id}/role`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'superadmin' })
    });
    assert.equal(badRole.status, 400);

    const notFound = await fetch(`${baseUrl}/api/users/00000000-0000-4000-8000-000000000099/role`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'agent' })
    });
    assert.equal(notFound.status, 404);
  });

  await t.test('prevents demoting or deactivating the last active admin', async () => {
    const demoteRes = await fetch(`${baseUrl}/api/users/${admin1.id}/role`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'agent' })
    });
    assert.equal(demoteRes.status, 409);

    const deactivateRes = await fetch(`${baseUrl}/api/users/${admin1.id}/status`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ isActive: false })
    });
    assert.equal(deactivateRes.status, 409);
  });

  await t.test('promotes user to admin, allows demoting one of two admins, logs USER_ROLE_UPDATED', async () => {
    // Promote agent -> admin (ignores unknown extra fields)
    const promoteRes = await fetch(`${baseUrl}/api/users/${agent.id}/role`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'admin', email: 'spoof@test.com', isActive: false })
    });
    assert.equal(promoteRes.status, 200);
    const promoted = (await promoteRes.json()).user;
    assert.equal(promoted.role, 'admin');
    assert.equal(promoted.email, agent.email);
    assert.equal(promoted.isActive, true);

    // Promoted user's existing session immediately gains admin access
    const checkAdmin = await fetch(`${baseUrl}/api/users`, {
      headers: { Authorization: `Bearer ${agentToken}` }
    });
    assert.equal(checkAdmin.status, 200);

    // Cannot self-deactivate even when another admin exists
    const selfDeact = await fetch(`${baseUrl}/api/users/${admin1.id}/status`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ isActive: false })
    });
    assert.equal(selfDeact.status, 409);

    // Demote agent back to agent succeeds (admin1 remains active)
    const demoteRes = await fetch(`${baseUrl}/api/users/${agent.id}/role`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'agent' })
    });
    assert.equal(demoteRes.status, 200);
    assert.equal((await demoteRes.json()).user.role, 'agent');

    // Audit log recorded both role updates
    const auditRes = await query("SELECT details, metadata FROM audit_logs WHERE action = 'USER_ROLE_UPDATED'");
    assert.equal(auditRes.rowCount, 2);
  });

  await t.test('deactivating a user revokes active sessions, blocks login, and logs USER_STATUS_UPDATED', async () => {
    const deactRes = await fetch(`${baseUrl}/api/users/${emp.id}/status`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ isActive: false })
    });
    assert.equal(deactRes.status, 200);
    const deactJson = await deactRes.json();
    assert.equal(deactJson.user.isActive, false);
    assert.ok(deactJson.sessionsRevoked >= 1);

    // Existing token is immediately rejected
    const meAfter = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${empToken}` }
    });
    assert.equal(meAfter.status, 401);

    // Inactive filter returns emp
    const inactiveRes = await fetch(`${baseUrl}/api/users?status=inactive`, {
      headers: { Authorization: `Bearer ${admin1Token}` }
    });
    const inactiveJson = await inactiveRes.json();
    assert.equal(inactiveJson.total, 1);
    assert.equal(inactiveJson.users[0].id, emp.id);

    // Login fails while deactivated
    const loginBlocked = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: emp.email, password: 'Password123!' })
    });
    assert.equal(loginBlocked.status, 401);

    // Reactivate allows login again
    const reactRes = await fetch(`${baseUrl}/api/users/${emp.id}/status`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ isActive: true })
    });
    assert.equal(reactRes.status, 200);
    assert.equal((await reactRes.json()).user.isActive, true);

    const loginRestored = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: emp.email, password: 'Password123!' })
    });
    assert.equal(loginRestored.status, 200);

    // Audit log recorded deactivation & reactivation
    const auditRes = await query("SELECT details FROM audit_logs WHERE action = 'USER_STATUS_UPDATED'");
    assert.equal(auditRes.rowCount, 2);
  });

  await t.test('POST /api/users blocks unauthenticated (401), employee (403), and agent (403)', async () => {
    // Refresh employee token (previous test revoked the earlier session during deactivation)
    empToken = (await loginUser({ email: emp.email, password: 'Password123!' })).session.token;

    const payload = {
      fullName: 'Unauth Agent',
      email: 'unauth.agent@smartdesk.test',
      employeeCode: 'EMP-9001',
      department: 'Networking',
      role: 'agent',
      password: 'Agent!Pass#2026',
      confirmPassword: 'Agent!Pass#2026'
    };

    assert.equal(
      (await fetch(`${baseUrl}/api/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      })).status,
      401
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/users`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${empToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      })).status,
      403
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/users`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      })).status,
      403
    );
  });

  await t.test('POST /api/users validates department, role lock, employee code, and password rules', async () => {
    const base = {
      fullName: 'Validation Agent',
      email: 'val.agent@smartdesk.test',
      employeeCode: 'EMP-3001',
      department: 'Networking',
      role: 'agent',
      password: 'Agent!Pass#2026',
      confirmPassword: 'Agent!Pass#2026'
    };

    // Invalid departments
    for (const badDept of ['Marketing', 'IT Support', 'Networking Team', '']) {
      const r = await fetch(`${baseUrl}/api/users`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...base, department: badDept })
      });
      assert.equal(r.status, 400, `Expected 400 for invalid department "${badDept}"`);
    }

    // Attempted role escalation (admin / employee / superadmin)
    for (const badRole of ['admin', 'employee', 'superadmin']) {
      const r = await fetch(`${baseUrl}/api/users`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...base, role: badRole })
      });
      assert.equal(r.status, 400, `Expected 400 for non-agent role "${badRole}"`);
    }

    // Invalid employee code
    assert.equal(
      (await fetch(`${baseUrl}/api/users`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...base, employeeCode: 'BADCODE' })
      })).status,
      400
    );

    // Weak password & mismatch
    assert.equal(
      (await fetch(`${baseUrl}/api/users`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...base, password: 'weak', confirmPassword: 'weak' })
      })).status,
      400
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/users`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...base, confirmPassword: 'Different!Pass#2026' })
      })).status,
      400
    );
  });

  await t.test('Admin creates Agent accounts for all 4 departments, blocks duplicates, hashes passwords, logs audit', async () => {
    const departments = [
      { dept: 'Networking', code: 'emp-4001', email: 'Net.Agent@SmartDesk.Test', name: 'Net Agent' },
      { dept: 'Software', code: 'EMP-4002', email: 'soft.agent@smartdesk.test', name: 'Soft Agent' },
      { dept: 'Hardware', code: 'EMP-4003', email: 'hard.agent@smartdesk.test', name: 'Hard Agent' },
      { dept: 'Security', code: 'EMP-4004', email: 'sec.agent@smartdesk.test', name: 'Sec Agent' }
    ];
    const tempPass = 'Agent!Strong#2026';

    const createdIds = [];
    for (const item of departments) {
      const res = await fetch(`${baseUrl}/api/users`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fullName: item.name,
          email: item.email,
          employeeCode: item.code,
          department: item.dept,
          password: tempPass,
          confirmPassword: tempPass
        })
      });
      assert.equal(res.status, 201, `Expected 201 creating ${item.dept} agent`);
      const json = await res.json();
      assert.equal(json.success, true);
      assert.equal(json.user.role, 'agent');
      assert.equal(json.user.department, item.dept);
      assert.equal(json.user.email, item.email.toLowerCase());
      assert.equal(json.user.employeeCode, item.code.toUpperCase());
      assert.equal(json.user.isActive, true);
      assert.equal('password_hash' in json.user, false);
      assert.equal('password' in json.user, false);
      assert.equal('token_hash' in json.user, false);
      createdIds.push(json.user.id);

      // Verify password hashed (never plaintext)
      const dbRow = await query('SELECT password_hash FROM users WHERE id = $1', [json.user.id]);
      assert.equal(dbRow.rowCount, 1);
      assert.notEqual(dbRow.rows[0].password_hash, tempPass);
      assert.ok(dbRow.rows[0].password_hash.startsWith('$2'));

      // Verify created agent can actually log in (HTTP-only cookie) and CANNOT access admin user APIs
      const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: item.email.toLowerCase(), password: tempPass })
      });
      assert.equal(loginRes.status, 200);
      const setCookie = loginRes.headers.get('set-cookie') || '';
      const cookieHeader = setCookie.split(';')[0];
      assert.ok(cookieHeader.length > 0, 'Expected session cookie on login');
      assert.equal(
        (await fetch(`${baseUrl}/api/users`, { headers: { Cookie: cookieHeader } })).status,
        403
      );
      assert.equal(
        (await fetch(`${baseUrl}/api/users`, {
          method: 'POST',
          headers: { Cookie: cookieHeader, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fullName: 'Escalated',
            email: 'esc@smartdesk.test',
            employeeCode: 'EMP-9999',
            department: 'Security',
            password: tempPass,
            confirmPassword: tempPass
          })
        })).status,
        403
      );
    }

    // Duplicate email (case-insensitive) -> 409
    const dupEmailRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Dup Email',
        email: 'NET.AGENT@SMARTDESK.TEST',
        employeeCode: 'EMP-5001',
        department: 'Networking',
        password: tempPass,
        confirmPassword: tempPass
      })
    });
    assert.equal(dupEmailRes.status, 409);

    // Duplicate employee code (case-insensitive) -> 409
    const dupCodeRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Dup Code',
        email: 'unique.code@smartdesk.test',
        employeeCode: 'emp-4002',
        department: 'Software',
        password: tempPass,
        confirmPassword: tempPass
      })
    });
    assert.equal(dupCodeRes.status, 409);

    // GET /api/users includes agentDepartments & emailDeliveryConfigured, and preserves existing accounts
    const listJson = await (await fetch(`${baseUrl}/api/users`, {
      headers: { Authorization: `Bearer ${admin1Token}` }
    })).json();
    assert.deepEqual(listJson.agentDepartments, ['Networking', 'Software', 'Hardware', 'Security']);
    assert.equal(typeof listJson.emailDeliveryConfigured, 'boolean');
    assert.equal(listJson.summary.admins, 1);
    assert.equal(listJson.summary.employees, 1);
    assert.equal(listJson.summary.agents, 5); // 1 original + 4 newly created

    // Audit log recorded all 4 AGENT_ACCOUNT_CREATED entries with zero password leakage
    const auditRes = await query("SELECT details, metadata FROM audit_logs WHERE action = 'AGENT_ACCOUNT_CREATED'");
    assert.equal(auditRes.rowCount, 4);
    for (const row of auditRes.rows) {
      assert.equal(String(row.details || '').includes(tempPass), false);
      assert.equal(String(row.metadata || '').includes(tempPass), false);
      assert.equal(String(row.metadata || '').includes('$2'), false);
    }
  });
});
