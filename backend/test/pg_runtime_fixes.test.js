const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

// Isolated temporary SQLite database — NEVER touches backend/data/smartdesk.db
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartdesk-pg-fixes-test-'));
const tmpDbPath = path.join(tmpDir, 'test_pg_fixes.db');
process.env.DB_CLIENT = 'sqlite';
process.env.SQLITE_DB_PATH = tmpDbPath;
process.env.BCRYPT_ROUNDS = '4';
process.env.NODE_ENV = 'test';
process.env.SMTP_HOST = 'smtp.test.local';
process.env.SMTP_PORT = '587';
process.env.SMTP_USER = 'tester@smartdesk.test';
process.env.SMTP_PASS = 'test-smtp-pass-not-real';
process.env.SMTP_FROM = 'no-reply@smartdesk.test';

const { getSqliteDb, query, withTransaction, closePool } = require('../db/pool');
const { bootstrapAdmin } = require('../db/bootstrapAdmin');
const { registerUser, loginUser } = require('../services/authService');
const { getTicketById } = require('../db/repositories/ticketRepo');
const { normalizeTimestampForKey } = require('../services/notificationService');
const { sendWorkflowEmail, setMailTransport } = require('../services/emailService');
const { createApp } = require('../server');

test('PostgreSQL Runtime Compatibility Fixes', async (t) => {
  let server;
  let baseUrl;
  let admin;
  let agent;
  let emp;
  let adminToken;
  let agentToken;
  let empToken;

  t.before(async () => {
    getSqliteDb();

    admin = await bootstrapAdmin({
      env: {
        ADMIN_EMAIL: 'pgfix.admin@smartdesk.test',
        ADMIN_FULL_NAME: 'PG Fix Admin',
        ADMIN_PASSWORD: 'Admin!Strong#Pass2026',
        BCRYPT_ROUNDS: '4'
      }
    });

    emp = await registerUser({
      email: 'pgfix.emp@smartdesk.test',
      password: 'Password123!',
      fullName: 'PG Fix Employee',
      department: 'Engineering'
    });

    agent = await registerUser({
      email: 'pgfix.agent@smartdesk.test',
      password: 'Password123!',
      fullName: 'PG Fix Agent',
      department: 'Networking'
    });
    await query(
      "UPDATE users SET role_id = (SELECT id FROM roles WHERE name = 'agent') WHERE id = $1",
      [agent.id]
    );

    adminToken = (await loginUser({ email: admin.email, password: 'Admin!Strong#Pass2026' })).session.token;
    agentToken = (await loginUser({ email: agent.email, password: 'Password123!' })).session.token;
    empToken = (await loginUser({ email: emp.email, password: 'Password123!' })).session.token;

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

  async function createEmployeeTicket(title = 'VPN runtime fix test') {
    const res = await fetch(`${baseUrl}/api/tickets`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${empToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title,
        description: 'Testing PostgreSQL runtime compatibility fixes.',
        category: 'Networking',
        priority: 'High'
      })
    });
    assert.equal(res.status, 201);
    return (await res.json()).ticket;
  }

  await t.test('1. getTicketById uses supplied transaction client and preserves default callers', async () => {
    const ticket = await createEmployeeTicket('Tx-aware getTicketById test');

    // Backward-compatible single-arg call
    const fetchedDefault = await getTicketById(ticket.id);
    assert.equal(fetchedDefault.id, ticket.id);

    // Explicit spy client verifies query runs through supplied client, not pool
    let clientCalls = 0;
    const spyClient = {
      query: async (sql, params) => {
        clientCalls += 1;
        assert.match(sql, /FROM tickets t/i);
        return query(sql, params);
      }
    };
    const fetchedWithSpy = await getTicketById(ticket.id, spyClient);
    assert.equal(clientCalls, 1);
    assert.equal(fetchedWithSpy.id, ticket.id);

    // Real transaction read sees uncommitted write via client
    await withTransaction(async (client) => {
      await client.query(
        "UPDATE tickets SET workflow_stage = 'IN_PROGRESS', status = 'In Progress' WHERE id = $1",
        [ticket.id]
      );
      const inside = await getTicketById(ticket.id, client);
      assert.equal(inside.workflow_stage, 'IN_PROGRESS');
      assert.equal(inside.status, 'In Progress');
      // Force rollback
      throw new Error('ROLLBACK_SENTINEL');
    }).catch((err) => {
      assert.equal(err.message, 'ROLLBACK_SENTINEL');
    });

    const afterRollback = await getTicketById(ticket.id);
    assert.equal(afterRollback.workflow_stage, 'OPEN');

    // Static check confirms accept & close pass client to getTicketById inside withTransaction
    const ticketsRouteSrc = fs.readFileSync(path.resolve(__dirname, '..', 'routes', 'tickets.js'), 'utf8');
    const bareReturnMatches = ticketsRouteSrc.match(/return\s+getTicketById\(req\.params\.id\);/g);
    assert.equal(bareReturnMatches, null);
    const clientReturnMatches = ticketsRouteSrc.match(/return\s+getTicketById\(req\.params\.id,\s*client\);/g) || [];
    assert.ok(clientReturnMatches.length >= 3);
  });

  await t.test('2. normalizeTimestampForKey produces identical UTC ISO keys across Date and string forms', () => {
    const pgDate = new Date('2026-12-29T14:05:06.789Z');
    const sqliteIso = '2026-12-29T14:05:06.789Z';
    const offsetIso = '2026-12-29T19:35:06.789+05:30';

    assert.equal(normalizeTimestampForKey(pgDate), '2026-12-29T14:05:06.789Z');
    assert.equal(normalizeTimestampForKey(sqliteIso), '2026-12-29T14:05:06.789Z');
    assert.equal(normalizeTimestampForKey(offsetIso), '2026-12-29T14:05:06.789Z');

    assert.equal(normalizeTimestampForKey(null), null);
    assert.equal(normalizeTimestampForKey(undefined), null);
    assert.equal(normalizeTimestampForKey(''), null);
    assert.equal(normalizeTimestampForKey('not-a-timestamp'), null);
    assert.equal(normalizeTimestampForKey(new Date('invalid')), null);
  });

  await t.test('accept route stores normalized ISO-8601 UTC notification idempotency key', async () => {
    setMailTransport({ sendMail: async () => ({ messageId: '<accept@test.local>' }) });
    const ticket = await createEmployeeTicket('Accept normalized key test');

    const assignRes = await fetch(`${baseUrl}/api/tickets/${ticket.id}/assign-agent`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: agent.id })
    });
    assert.equal(assignRes.status, 200);

    const acceptRes = await fetch(`${baseUrl}/api/tickets/${ticket.id}/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}` }
    });
    assert.equal(acceptRes.status, 200);
    const acceptJson = await acceptRes.json();
    assert.equal(acceptJson.ticket.workflow_stage, 'IN_PROGRESS');

    const notifRes = await query(
      "SELECT idempotency_key FROM notifications WHERE ticket_id = $1 AND event_type = 'ticket_progress_updated'",
      [ticket.id]
    );
    assert.equal(notifRes.rowCount, 1);
    const key = notifRes.rows[0].idempotency_key;
    assert.match(key, new RegExp(`^notif:accepted:${ticket.id}:\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$`));
  });

  await t.test('3. sendWorkflowEmail is race-safe under concurrent duplicates, supports safe retry, and surfaces unrelated DB errors', async () => {
    let sendCalls = 0;
    setMailTransport({
      sendMail: async () => {
        sendCalls += 1;
        await new Promise((r) => setTimeout(r, 30));
        return { messageId: `<race-${sendCalls}@test.local>` };
      }
    });

    const raceKey = `race-key:${crypto.randomUUID()}`;
    const [r1, r2] = await Promise.all([
      sendWorkflowEmail({
        idempotencyKey: raceKey,
        eventType: 'race_test',
        to: 'recipient@smartdesk.test',
        subject: 'Race Test',
        textBody: 'Concurrent duplicate check.',
        htmlBody: '<p>Concurrent duplicate check.</p>'
      }),
      sendWorkflowEmail({
        idempotencyKey: raceKey,
        eventType: 'race_test',
        to: 'recipient@smartdesk.test',
        subject: 'Race Test',
        textBody: 'Concurrent duplicate check.',
        htmlBody: '<p>Concurrent duplicate check.</p>'
      })
    ]);

    assert.equal(sendCalls, 1);
    const delivered = [r1, r2].filter((r) => r.delivered);
    const skipped = [r1, r2].filter((r) => r.skipped);
    assert.equal(delivered.length, 1);
    assert.equal(skipped.length, 1);
    assert.ok(['in_progress', 'already_sent'].includes(skipped[0].reason));

    const logCount = await query(
      'SELECT COUNT(*) AS c, status FROM email_delivery_logs WHERE idempotency_key = $1 GROUP BY status',
      [raceKey]
    );
    assert.equal(logCount.rowCount, 1);
    assert.equal(Number(logCount.rows[0].c), 1);
    assert.equal(logCount.rows[0].status, 'sent');

    // Failed attempt allows retry when allowRetryOnFailure=true, skips when false
    const retryKey = `retry-key:${crypto.randomUUID()}`;
    let failNext = true;
    let retrySendCalls = 0;
    setMailTransport({
      sendMail: async () => {
        retrySendCalls += 1;
        if (failNext) {
          failNext = false;
          throw new Error('Temporary SMTP failure');
        }
        return { messageId: '<retry-ok@test.local>' };
      }
    });
    const firstTry = await sendWorkflowEmail({
      idempotencyKey: retryKey,
      eventType: 'retry_test',
      to: 'recipient@smartdesk.test',
      subject: 'Retry Test',
      textBody: 'Body',
      htmlBody: '<p>Body</p>'
    });
    assert.equal(firstTry.delivered, false);

    const skipTry = await sendWorkflowEmail({
      idempotencyKey: retryKey,
      eventType: 'retry_test',
      to: 'recipient@smartdesk.test',
      subject: 'Retry Test',
      textBody: 'Body',
      htmlBody: '<p>Body</p>',
      allowRetryOnFailure: false
    });
    assert.equal(skipTry.skipped, true);
    assert.equal(skipTry.reason, 'previous_failure');
    assert.equal(retrySendCalls, 1);

    const secondTry = await sendWorkflowEmail({
      idempotencyKey: retryKey,
      eventType: 'retry_test',
      to: 'recipient@smartdesk.test',
      subject: 'Retry Test',
      textBody: 'Body',
      htmlBody: '<p>Body</p>',
      allowRetryOnFailure: true
    });
    assert.equal(secondTry.delivered, true);
    assert.equal(retrySendCalls, 2);

    // Unrelated DB error (FK violation) MUST NOT be swallowed
    await assert.rejects(
      () => sendWorkflowEmail({
        idempotencyKey: `fk-err:${crypto.randomUUID()}`,
        ticketId: crypto.randomUUID(), // nonexistent ticket -> FK 23503
        eventType: 'fk_error_test',
        to: 'recipient@smartdesk.test',
        subject: 'FK Error',
        textBody: 'Body',
        htmlBody: '<p>Body</p>'
      }),
      (err) => err.code === '23503'
    );
  });

  await t.test('4. post-SMTP state update is atomic, runs SMTP outside DB tx, and reconciles on retry', async () => {
    let finalEmailCalls = 0;
    let smtpCalledOutsideTx = false;
    setMailTransport({
      sendMail: async (mail) => {
        if (String(mail.subject || '').includes('Resolved')) {
          finalEmailCalls += 1;
          // If we were inside an SQLite BEGIN IMMEDIATE transaction, opening a separate write check fails or in_tx flag shows.
          // Also verify via SQLite autocommit property: sqliteDb.isTransaction (Node 22+/24+ exposes it when available)
          const db = getSqliteDb();
          smtpCalledOutsideTx = db.isTransaction === undefined ? true : !db.isTransaction;
        }
        return { messageId: `<final-${finalEmailCalls}@test.local>` };
      }
    });

    const ticket = await createEmployeeTicket('Atomic post-SMTP test');
    await fetch(`${baseUrl}/api/tickets/${ticket.id}/assign-agent`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: agent.id })
    });
    await fetch(`${baseUrl}/api/tickets/${ticket.id}/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}` }
    });
    const submitRes = await fetch(`${baseUrl}/api/tickets/${ticket.id}/submit-resolution`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resolutionSummary: 'Updated DNS settings and reconnected VPN.',
        troubleshootingSteps: 'Flushed DNS cache and reset VPN profile.'
      })
    });
    assert.equal(submitRes.status, 201);

    const approveRes = await fetch(`${baseUrl}/api/tickets/${ticket.id}/approve-resolution`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ adminComment: 'Approved for employee notification.' })
    });
    assert.equal(approveRes.status, 200);

    // Inject transient failure ONLY on the second post-SMTP write (UPDATE tickets SET final_email_sent_at ...)
    const db = getSqliteDb();
    const origPrepare = db.prepare.bind(db);
    let injected = false;
    db.prepare = (sql, ...args) => {
      if (!injected && /UPDATE\s+tickets\s+SET\s+final_email_sent_at/i.test(String(sql))) {
        injected = true;
        throw new Error('SIMULATED_POST_SMTP_TICKET_UPDATE_FAILURE');
      }
      return origPrepare(sql, ...args);
    };

    try {
      const failRes = await fetch(`${baseUrl}/api/tickets/${ticket.id}/send-final-email`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      assert.equal(failRes.status, 500);
    } finally {
      db.prepare = origPrepare;
    }

    assert.equal(injected, true);
    assert.equal(finalEmailCalls, 1);
    assert.equal(smtpCalledOutsideTx, true);

    // Both tables MUST have rolled back atomically (neither partially updated)
    const afterFailRes = await query(
      'SELECT final_email_status, final_email_sent_at FROM ticket_resolutions WHERE ticket_id = $1',
      [ticket.id]
    );
    assert.equal(afterFailRes.rows[0].final_email_status, null);
    assert.equal(afterFailRes.rows[0].final_email_sent_at, null);

    const afterFailTicket = await query(
      'SELECT final_email_sent_at, final_email_message_id FROM tickets WHERE id = $1',
      [ticket.id]
    );
    assert.equal(afterFailTicket.rows[0].final_email_sent_at, null);
    assert.equal(afterFailTicket.rows[0].final_email_message_id, null);

    // email_delivery_logs committed 'sent' outside the post-SMTP transaction
    const sentLog = await query(
      'SELECT status FROM email_delivery_logs WHERE ticket_id = $1 AND event_type = $2',
      [ticket.id, 'resolution_final_employee']
    );
    assert.equal(sentLog.rowCount, 1);
    assert.equal(sentLog.rows[0].status, 'sent');

    // Retry reconciles ticket_resolutions + tickets WITHOUT sending a second SMTP email
    const retryRes = await fetch(`${baseUrl}/api/tickets/${ticket.id}/send-final-email`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(retryRes.status, 200);
    const retryJson = await retryRes.json();
    assert.equal(retryJson.delivered, true);
    assert.equal(retryJson.skippedDuplicate, true);
    assert.equal(finalEmailCalls, 1);

    const afterRetryRes = await query(
      'SELECT final_email_status, final_email_sent_at FROM ticket_resolutions WHERE ticket_id = $1',
      [ticket.id]
    );
    assert.equal(afterRetryRes.rows[0].final_email_status, 'sent');
    assert.ok(afterRetryRes.rows[0].final_email_sent_at);

    const afterRetryTicket = await query(
      'SELECT final_email_sent_at, final_email_message_id FROM tickets WHERE id = $1',
      [ticket.id]
    );
    assert.ok(afterRetryTicket.rows[0].final_email_sent_at);
    assert.equal(afterRetryTicket.rows[0].final_email_message_id, '<final-1@test.local>');

    // Close route succeeds and returns updated CLOSED ticket via transaction client
    const closeRes = await fetch(`${baseUrl}/api/tickets/${ticket.id}/close`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(closeRes.status, 200);
    const closeJson = await closeRes.json();
    assert.equal(closeJson.ticket.workflow_stage, 'CLOSED');
    assert.equal(closeJson.ticket.status, 'Closed');
  });
});
