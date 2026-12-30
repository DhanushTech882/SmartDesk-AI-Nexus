const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Isolated temporary SQLite database — NEVER touches backend/data/smartdesk.db
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartdesk-workflow-test-'));
const tmpDbPath = path.join(tmpDir, 'test_workflow.db');
process.env.DB_CLIENT = 'sqlite';
process.env.SQLITE_DB_PATH = tmpDbPath;
process.env.BCRYPT_ROUNDS = '4';
process.env.NODE_ENV = 'test';
process.env.ADMIN_NOTIFICATION_EMAIL = 'dhandhan554354@gmail.com';
process.env.SMTP_FROM = 'noreply@smartdesk.test';

const { getSqliteDb, query, closePool } = require('../db/pool');
const { bootstrapAdmin } = require('../db/bootstrapAdmin');
const { registerUser, loginUser } = require('../services/authService');
const { setMailTransport } = require('../services/emailService');
const { createApp } = require('../server');

test('Enterprise ITSM Workflow — Full Employee → Admin → Agent → Admin → Employee Lifecycle', async (t) => {
  let server;
  let baseUrl;
  let admin;
  let emp1;
  let emp2;
  let netAgent;
  let secAgent;
  let adminToken;
  let emp1Token;
  let emp2Token;
  let netAgentToken;
  let secAgentToken;
  let sentEmails = [];
  let failNextSend = false;
  let ticketId;
  let ticketNumber;
  let msgSeq = 0;

  t.before(async () => {
    getSqliteDb();

    setMailTransport({
      async sendMail(opts) {
        if (failNextSend) {
          throw new Error('Simulated Brevo SMTP 550 temporary failure');
        }
        msgSeq += 1;
        const messageId = `<mock-${msgSeq}@smartdesk.test>`;
        sentEmails.push({ ...opts, messageId });
        return { messageId };
      }
    });

    admin = await bootstrapAdmin({
      env: {
        ADMIN_EMAIL: 'dhandhan554354@gmail.com',
        ADMIN_FULL_NAME: 'IT Admin',
        ADMIN_PASSWORD: 'Admin!Strong#Pass2026',
        BCRYPT_ROUNDS: '4'
      }
    });

    emp1 = await registerUser({
      email: 'alice.workflow@smartdesk.test',
      password: 'Password123!',
      fullName: 'Alice Employee',
      department: 'Engineering',
      employeeCode: 'EMP-1101'
    });
    emp2 = await registerUser({
      email: 'bob.workflow@smartdesk.test',
      password: 'Password123!',
      fullName: 'Bob Employee',
      department: 'Finance',
      employeeCode: 'EMP-1102'
    });

    netAgent = await registerUser({
      email: 'ravanangoku557@gmail.com',
      password: 'Password123!',
      fullName: 'Networking Specialist',
      department: 'Networking',
      employeeCode: 'EMP-2001'
    });
    await query("UPDATE users SET role_id = (SELECT id FROM roles WHERE name = 'agent') WHERE id = $1", [netAgent.id]);

    secAgent = await registerUser({
      email: 'fazilfazil07271@gmail.com',
      password: 'Password123!',
      fullName: 'Security Specialist',
      department: 'Security',
      employeeCode: 'EMP-2004'
    });
    await query("UPDATE users SET role_id = (SELECT id FROM roles WHERE name = 'agent') WHERE id = $1", [secAgent.id]);

    adminToken = (await loginUser({ email: admin.email, password: 'Admin!Strong#Pass2026' })).session.token;
    emp1Token = (await loginUser({ email: emp1.email, password: 'Password123!' })).session.token;
    emp2Token = (await loginUser({ email: emp2.email, password: 'Password123!' })).session.token;
    netAgentToken = (await loginUser({ email: netAgent.email, password: 'Password123!' })).session.token;
    secAgentToken = (await loginUser({ email: secAgent.email, password: 'Password123!' })).session.token;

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
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (_) {}
  });

  await t.test('1-2. Employee creates Networking ticket; Admin receives email & in-app notification', async () => {
    sentEmails = [];
    const res = await fetch(`${baseUrl}/api/tickets`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${emp1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Office VPN drops every 5 minutes',
        description: 'GlobalProtect drops repeatedly on floor 3 WiFi.',
        category: 'Networking',
        priority: 'High'
      })
    });
    assert.equal(res.status, 201);
    const json = await res.json();
    ticketId = json.ticket.id;
    ticketNumber = json.ticket.ticket_number;
    assert.equal(json.ticket.workflow_stage, 'OPEN');
    assert.equal(json.ticket.recommended_agent_department, 'Networking');
    assert.equal(json.adminEmailNotification.delivered, true);

    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].to, 'dhandhan554354@gmail.com');
    assert.equal(sentEmails[0].subject, `New IT Support Ticket Created – ${ticketNumber}`);
    assert.ok(sentEmails[0].text.includes('Alice Employee'));

    // Admin sees in-app notification
    const adminNotifs = await (await fetch(`${baseUrl}/api/notifications`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).json();
    assert.ok(adminNotifs.notifications.some((n) => n.ticketId === ticketId && n.title.includes('New ticket created')));

    // Employee 2 CANNOT access Employee 1's ticket
    assert.equal(
      (await fetch(`${baseUrl}/api/tickets/${ticketId}`, { headers: { Authorization: `Bearer ${emp2Token}` } })).status,
      403
    );
  });

  await t.test('3-5. Admin assigns Networking Agent; Agent & Employee receive separate emails; retries do NOT duplicate', async () => {
    sentEmails = [];
    // Employee & Agent blocked from Admin assign-agent endpoint
    assert.equal(
      (await fetch(`${baseUrl}/api/tickets/${ticketId}/assign-agent`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${emp1Token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: netAgent.id, confirmed: true })
      })).status,
      403
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/tickets/${ticketId}/assign-agent`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${secAgentToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: netAgent.id, confirmed: true })
      })).status,
      403
    );

    const res = await fetch(`${baseUrl}/api/tickets/${ticketId}/assign-agent`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: netAgent.id, reason: 'Routing to Networking lead', confirmed: true })
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ticket.workflow_stage, 'ASSIGNED');
    assert.equal(data.ticket.assigned_agent_id, netAgent.id);
    assert.equal(data.departmentMatchesRecommendation, true);
    assert.equal(data.emails.agent.delivered, true);
    assert.equal(data.emails.employee.delivered, true);

    assert.equal(sentEmails.length, 2);
    const toAgent = sentEmails.find((e) => e.to === netAgent.email);
    const toEmp = sentEmails.find((e) => e.to === emp1.email);
    assert.ok(toAgent && toAgent.subject === `New IT Support Ticket Assigned – ${ticketNumber}`);
    assert.ok(toEmp && toEmp.subject === `Your IT Support Ticket Has Been Assigned – ${ticketNumber}`);

    // Retry same assignment -> zero duplicate emails sent!
    const retryRes = await fetch(`${baseUrl}/api/tickets/${ticketId}/assign-agent`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: netAgent.id, confirmed: true })
    });
    assert.equal(retryRes.status, 200);
    const retryData = await retryRes.json();
    assert.equal(retryData.changed, false);
    assert.equal(retryData.emails.agent.skipped, true);
    assert.equal(retryData.emails.employee.skipped, true);
    assert.equal(sentEmails.length, 2);
  });

  await t.test('6-8. Agent accepts, requests info, posts internal note (never emailed to Employee), Employee replies', async () => {
    sentEmails = [];
    const acceptRes = await fetch(`${baseUrl}/api/tickets/${ticketId}/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${netAgentToken}` }
    });
    assert.equal(acceptRes.status, 200);
    assert.equal((await acceptRes.json()).ticket.workflow_stage, 'IN_PROGRESS');

    // Internal note -> NEVER emails employee and NEVER visible to employee
    const intRes = await fetch(`${baseUrl}/api/tickets/${ticketId}/comments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${netAgentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'INTERNAL_SECRET_DIAGNOSTIC', visibility: 'internal' })
    });
    assert.equal(intRes.status, 201);
    assert.equal(sentEmails.length, 0);

    // Agent requests additional info -> WAITING_EMPLOYEE + emails employee
    const reqInfoRes = await fetch(`${baseUrl}/api/tickets/${ticketId}/request-info`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${netAgentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Please share the exact time the VPN disconnected.' })
    });
    assert.equal(reqInfoRes.status, 200);
    assert.equal((await reqInfoRes.json()).ticket.workflow_stage, 'WAITING_EMPLOYEE');
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].to, emp1.email);

    // Employee checks detail -> sees public reply ONLY, zero internal note leak
    const empDetail = await (await fetch(`${baseUrl}/api/tickets/${ticketId}`, {
      headers: { Authorization: `Bearer ${emp1Token}` }
    })).json();
    assert.ok(!JSON.stringify(empDetail).includes('INTERNAL_SECRET_DIAGNOSTIC'));

    // Employee replies -> emails assigned Agent
    sentEmails = [];
    const empReply = await fetch(`${baseUrl}/api/tickets/${ticketId}/comments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${emp1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'It disconnected at 10:15 AM IST.' })
    });
    assert.equal(empReply.status, 201);
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].to, netAgent.email);

    // Agent CANNOT directly close ticket
    const agentClose = await fetch(`${baseUrl}/api/tickets/${ticketId}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${netAgentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'Closed' })
    });
    assert.equal(agentClose.status, 403);
    const agentCloseEndpoint = await fetch(`${baseUrl}/api/tickets/${ticketId}/close`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${netAgentToken}` }
    });
    assert.equal(agentCloseEndpoint.status, 403);
  });

  await t.test('9-13. Agent submits resolution -> Admin rejects -> Agent resubmits -> Admin approves', async () => {
    sentEmails = [];
    const sub1 = await fetch(`${baseUrl}/api/tickets/${ticketId}/submit-resolution`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${netAgentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resolutionSummary: 'Restarted VPN client once.',
        troubleshootingSteps: 'Rebooted client adapter.',
        resolutionNotes: 'Initial attempt.'
      })
    });
    assert.equal(sub1.status, 201);
    assert.equal((await sub1.json()).ticket.workflow_stage, 'RESOLVED_PENDING_ADMIN');
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].to, 'dhandhan554354@gmail.com');
    assert.equal(sentEmails[0].subject, `Ticket Resolution Awaiting Approval – ${ticketNumber}`);

    // Agent cannot access Admin pending queue or approve/reject
    assert.equal(
      (await fetch(`${baseUrl}/api/resolutions/pending`, { headers: { Authorization: `Bearer ${netAgentToken}` } })).status,
      403
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/tickets/${ticketId}/approve-resolution`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${netAgentToken}` }
      })).status,
      403
    );

    // Admin sees pending queue
    const pendingList = await (await fetch(`${baseUrl}/api/resolutions/pending`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).json();
    assert.equal(pendingList.resolutions.length, 1);

    // Admin rejects resolution -> returns to IN_PROGRESS & notifies Agent
    sentEmails = [];
    const rejRes = await fetch(`${baseUrl}/api/tickets/${ticketId}/reject-resolution`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ adminComment: 'Please verify stability for 2 hours and rotate gateway cert.' })
    });
    assert.equal(rejRes.status, 200);
    assert.equal((await rejRes.json()).ticket.workflow_stage, 'IN_PROGRESS');
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].to, netAgent.email);

    // Employee must NOT see rejected resolution or internal Admin rejection note
    const empCheck = await (await fetch(`${baseUrl}/api/tickets/${ticketId}`, {
      headers: { Authorization: `Bearer ${emp1Token}` }
    })).json();
    assert.ok(!JSON.stringify(empCheck).includes('rotate gateway cert'));

    // Agent resubmits improved resolution (previous rejected record preserved!)
    sentEmails = [];
    const sub2 = await fetch(`${baseUrl}/api/tickets/${ticketId}/submit-resolution`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${netAgentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resolutionSummary: 'Rotated gateway cert and flushed DNS/VPN leases.',
        troubleshootingSteps: '1. Flushed DNS. 2. Rotated cert. 3. Verified 2h stability.',
        resolutionNotes: 'Confirmed stable with user.'
      })
    });
    assert.equal(sub2.status, 201);

    // Admin approves resolution
    const appRes = await fetch(`${baseUrl}/api/tickets/${ticketId}/approve-resolution`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ adminComment: 'Approved — great root-cause fix.' })
    });
    assert.equal(appRes.status, 200);
    const appJson = await appRes.json();
    assert.ok(appJson.finalEmailPreview.subject.includes(ticketNumber));
    assert.equal(appJson.finalEmailPreview.recipientEmail, emp1.email);

    // Preserved BOTH rejected + approved resolution history rows
    const histRows = await query('SELECT status FROM ticket_resolutions WHERE ticket_id = $1', [ticketId]);
    assert.equal(histRows.rowCount, 2);
  });

  await t.test('14-18. SMTP failure blocks closure; retry succeeds without duplicates; Admin closes ticket', async () => {
    // Cannot close before final email delivered!
    const earlyClose = await fetch(`${baseUrl}/api/tickets/${ticketId}/close`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(earlyClose.status, 409);

    // Simulate SMTP failure -> returns 502 and does NOT close ticket!
    failNextSend = true;
    sentEmails = [];
    const failRes = await fetch(`${baseUrl}/api/tickets/${ticketId}/send-final-email`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject: `Your IT Support Ticket Has Been Resolved – ${ticketNumber}`,
        body: 'Hello Alice, your VPN gateway issue has been fully resolved and verified.'
      })
    });
    assert.equal(failRes.status, 502);
    assert.equal((await failRes.json()).ticketClosed, false);

    // Still blocked from closure after SMTP failure
    assert.equal(
      (await fetch(`${baseUrl}/api/tickets/${ticketId}/close`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` }
      })).status,
      409
    );

    // SMTP recovers -> retry succeeds
    failNextSend = false;
    const okSend = await fetch(`${baseUrl}/api/tickets/${ticketId}/send-final-email`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject: `Your IT Support Ticket Has Been Resolved – ${ticketNumber}`,
        body: 'Hello Alice, your VPN gateway issue has been fully resolved and verified.'
      })
    });
    assert.equal(okSend.status, 200);
    assert.equal((await okSend.json()).delivered, true);
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].to, emp1.email);

    // Retrying send-final-email after acceptance skips duplicate!
    const dupSend = await fetch(`${baseUrl}/api/tickets/${ticketId}/send-final-email`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' }
    });
    assert.equal(dupSend.status, 200);
    assert.equal((await dupSend.json()).skippedDuplicate, true);
    assert.equal(sentEmails.length, 1);

    // Admin confirms closure -> CLOSED
    const closeRes = await fetch(`${baseUrl}/api/tickets/${ticketId}/close`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(closeRes.status, 200);
    const closedTicket = (await closeRes.json()).ticket;
    assert.equal(closedTicket.workflow_stage, 'CLOSED');
    assert.equal(closedTicket.status, 'Closed');
    assert.ok(closedTicket.closed_at);

    // Employee sees CLOSED ticket & closure notification
    const empTicket = await (await fetch(`${baseUrl}/api/tickets/${ticketId}`, {
      headers: { Authorization: `Bearer ${emp1Token}` }
    })).json();
    assert.equal(empTicket.ticket.workflow_stage, 'CLOSED');
    assert.equal(empTicket.resolutions.length, 1);

    // Complete audit trail preserved
    const audits = await query('SELECT action FROM audit_logs WHERE ticket_id = $1', [ticketId]);
    const actions = audits.rows.map((r) => r.action);
    for (const reqAction of [
      'TICKET_CREATED_MANUAL',
      'TICKET_ASSIGNED_BY_ADMIN',
      'TICKET_ACCEPTED',
      'INTERNAL_NOTE_ADDED',
      'RESOLUTION_SUBMITTED_FOR_ADMIN_REVIEW',
      'RESOLUTION_REJECTED',
      'RESOLUTION_APPROVED',
      'FINAL_RESOLUTION_EMAIL_FAILED',
      'FINAL_RESOLUTION_EMAIL_SENT',
      'TICKET_CLOSED'
    ]) {
      assert.ok(actions.includes(reqAction), `Expected audit action "${reqAction}" in ${actions.join(', ')}`);
    }
  });
});
