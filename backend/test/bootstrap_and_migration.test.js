const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const bcrypt = require('bcryptjs');

// Isolated temporary SQLite database and temp directory — NEVER touches smartdesk.db or legacy files
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartdesk-bootstrap-mig-test-'));
const tmpDbPath = path.join(tmpDir, 'test_bootstrap.db');
process.env.DB_CLIENT = 'sqlite';
process.env.SQLITE_DB_PATH = tmpDbPath;
process.env.NODE_ENV = 'test';

const { getSqliteDb, query, closePool } = require('../db/pool');
const { bootstrapAdmin, validateBootstrapEnv } = require('../db/bootstrapAdmin');
const {
  migrateJsonFile,
  deterministicUuid,
  toValidUuid,
  DEFAULT_LEGACY_NAMESPACE
} = require('../db/migrateLegacyData');
const { loginUser } = require('../services/authService');
const { setMailTransport } = require('../services/emailService');
const { createApp } = require('../server');

const UUID_V4_OR_V5_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

test('Safe Admin Bootstrap & Legacy Migration Idempotency', async (t) => {
  const strongPassword = 'Str0ng!Admin#Pass2026';
  let server;
  let baseUrl;

  t.before(async () => {
    getSqliteDb();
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

  await t.test('rejects missing environment variables without creating a user', async () => {
    await assert.rejects(
      () => bootstrapAdmin({ env: {} }),
      (err) =>
        err.statusCode === 400 &&
        /ADMIN_EMAIL/.test(err.message) &&
        /ADMIN_FULL_NAME/.test(err.message) &&
        /ADMIN_PASSWORD/.test(err.message)
    );

    await assert.rejects(
      () => bootstrapAdmin({ env: { ADMIN_EMAIL: 'admin@test.local', ADMIN_FULL_NAME: 'Admin One' } }),
      (err) => err.statusCode === 400 && /ADMIN_PASSWORD/.test(err.message)
    );

    const countRes = await query('SELECT COUNT(*) AS c FROM users');
    assert.equal(Number(countRes.rows[0].c), 0);
  });

  await t.test('rejects invalid email and weak passwords without echoing password value', () => {
    assert.throws(
      () =>
        validateBootstrapEnv({
          ADMIN_EMAIL: 'not-an-email',
          ADMIN_FULL_NAME: 'Admin One',
          ADMIN_PASSWORD: strongPassword
        }),
      (err) => err.statusCode === 400 && /ADMIN_EMAIL/.test(err.message)
    );

    const weakPwd = 'weakpass123';
    assert.throws(
      () =>
        validateBootstrapEnv({
          ADMIN_EMAIL: 'admin@test.local',
          ADMIN_FULL_NAME: 'Admin One',
          ADMIN_PASSWORD: weakPwd
        }),
      (err) => err.statusCode === 400 && !err.message.includes(weakPwd)
    );
  });

  await t.test('first admin creation succeeds, hashes password with bcrypt, and logs ADMIN_BOOTSTRAPPED', async () => {
    const admin = await bootstrapAdmin({
      env: {
        ADMIN_EMAIL: 'Root.Admin@SmartDesk.Test',
        ADMIN_FULL_NAME: 'Root Administrator',
        ADMIN_PASSWORD: strongPassword,
        ADMIN_DEPARTMENT: 'Platform SRE',
        BCRYPT_ROUNDS: '4' // fast hashing for test execution only; default in code is 12
      }
    });

    assert.equal(admin.email, 'root.admin@smartdesk.test');
    assert.equal(admin.role, 'admin');
    assert.equal(admin.department, 'Platform SRE');
    assert.equal('password' in admin, false);
    assert.equal('password_hash' in admin, false);

    // Verify stored hash is bcrypt and never plaintext
    const dbRow = await query('SELECT id, password_hash FROM users WHERE id = $1', [admin.id]);
    assert.equal(dbRow.rowCount, 1);
    const storedHash = dbRow.rows[0].password_hash;
    assert.notEqual(storedHash, strongPassword);
    assert.ok(!storedHash.includes(strongPassword));
    assert.match(storedHash, /^\$2[aby]\$/);
    assert.equal(await bcrypt.compare(strongPassword, storedHash), true);

    // Verify login works with bootstrapped credentials
    const loginRes = await loginUser({ email: 'root.admin@smartdesk.test', password: strongPassword });
    assert.equal(loginRes.user.role, 'admin');

    // Verify ADMIN_BOOTSTRAPPED audit log exists and leaks neither password nor hash
    const auditRes = await query("SELECT * FROM audit_logs WHERE action = 'ADMIN_BOOTSTRAPPED'");
    assert.equal(auditRes.rowCount, 1);
    const serializedAudit = JSON.stringify(auditRes.rows[0]);
    assert.ok(!serializedAudit.includes(strongPassword));
    assert.ok(!serializedAudit.includes(storedHash));
  });

  await t.test('second admin bootstrap is rejected while an active admin exists', async () => {
    await assert.rejects(
      () =>
        bootstrapAdmin({
          env: {
            ADMIN_EMAIL: 'second.admin@smartdesk.test',
            ADMIN_FULL_NAME: 'Second Admin',
            ADMIN_PASSWORD: 'Another!Strong#Pass99',
            BCRYPT_ROUNDS: '4'
          }
        }),
      (err) => err.statusCode === 409 && /active admin/i.test(err.message)
    );

    const adminCount = await query(
      `SELECT COUNT(*) AS c FROM users u
       INNER JOIN roles r ON r.id = u.role_id
       WHERE r.name = 'admin'`
    );
    assert.equal(Number(adminCount.rows[0].c), 1);
  });

  await t.test('public registration ignores supplied admin/agent role and stays employee-only', async () => {
    const sentOtps = new Map();
    setMailTransport({
      sendMail: async (mail) => {
        const match = String(mail.text || '').match(/\b(\d{6})\b/);
        if (match) sentOtps.set(String(mail.to).toLowerCase(), match[1]);
        return { messageId: 'mock-id' };
      }
    });
    try {
      let codeNum = 9101;
      for (const attemptedRole of ['admin', 'agent']) {
        const email = `public-${attemptedRole}@smartdesk.test`;
        const regRes = await fetch(`${baseUrl}/api/auth/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fullName: `Public ${attemptedRole}`,
            username: `public.${attemptedRole}`,
            email,
            department: 'Finance',
            employeeCode: `EMP-${codeNum++}`,
            password: 'Employee!Pass123',
            confirmPassword: 'Employee!Pass123',
            role: attemptedRole
          })
        });
        assert.equal(regRes.status, 202);
        const regBody = await regRes.json();
        assert.equal(regBody.requiresVerification, true);
        assert.equal(regBody.otp, undefined);

        const otp = sentOtps.get(email.toLowerCase());
        assert.match(otp, /^\d{6}$/);

        const verRes = await fetch(`${baseUrl}/api/auth/verify-otp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, otp })
        });
        assert.equal(verRes.status, 201);
        const verBody = await verRes.json();
        assert.equal(verBody.success, true);
        assert.equal(verBody.user.role, 'employee');
        assert.equal(verBody.user.emailVerified, true);
      }
    } finally {
      setMailTransport(null);
    }
  });

  await t.test('deterministic UUID helper is stable, distinct per record/entity, and preserves valid UUIDs', () => {
    const validUuid = '123e4567-e89b-12d3-a456-426614174000';
    assert.equal(toValidUuid(validUuid, { namespace: DEFAULT_LEGACY_NAMESPACE, entity: 'ticket' }), validUuid);

    const a1 = deterministicUuid('ns:ticket', 'id:legacy-1');
    const a2 = deterministicUuid('ns:ticket', 'id:legacy-1');
    const b = deterministicUuid('ns:ticket', 'id:legacy-2');
    const c = deterministicUuid('ns:transcript', 'id:legacy-1');

    assert.match(a1, UUID_V4_OR_V5_REGEX);
    assert.equal(a1, a2);
    assert.notEqual(a1, b);
    assert.notEqual(a1, c);

    const missing1 = toValidUuid(undefined, {
      namespace: 'ns',
      entity: 'ticket',
      fallbackIdentity: '{"title":"VPN down","created_at":"2026-01-01T00:00:00Z"}'
    });
    const missing2 = toValidUuid(null, {
      namespace: 'ns',
      entity: 'ticket',
      fallbackIdentity: '{"title":"VPN down","created_at":"2026-01-01T00:00:00Z"}'
    });
    const missingOther = toValidUuid('', {
      namespace: 'ns',
      entity: 'ticket',
      fallbackIdentity: '{"title":"Printer jammed","created_at":"2026-01-01T00:00:00Z"}'
    });

    assert.match(missing1, UUID_V4_OR_V5_REGEX);
    assert.equal(missing1, missing2);
    assert.notEqual(missing1, missingOther);
  });

  await t.test('legacy migration is idempotent across valid, non-UUID, and missing IDs', async () => {
    const sourcePath = path.join(tmpDir, 'synthetic_legacy.json');
    const existingValidTranscriptId = '11111111-1111-4111-8111-111111111111';
    const existingValidTicketId = '22222222-2222-4222-8222-222222222222';
    const existingValidAuditId = '33333333-3333-4333-8333-333333333333';

    const payload = {
      transcripts: [
        {
          id: existingValidTranscriptId,
          file_name: 'valid.wav',
          raw_text: 'Email me at user@example.com about VPN',
          created_at: '2026-01-01T10:00:00.000Z'
        },
        {
          id: 'legacy-tr-non-uuid',
          file_name: 'non_uuid.mp3',
          raw_text: 'Cannot connect to WiFi',
          created_at: '2026-01-02T10:00:00.000Z'
        },
        {
          file_name: 'missing_id.wav',
          raw_text: 'Laptop battery drains fast',
          created_at: '2026-01-03T10:00:00.000Z'
        }
      ],
      tickets: [
        {
          id: existingValidTicketId,
          ticket_number: 'SMD-LEGACY-100',
          transcript_id: existingValidTranscriptId,
          title: 'VPN disconnected',
          description: 'Contact user@example.com',
          category: 'Networking',
          priority: 'High',
          status: 'Open',
          created_at: '2026-01-01T10:05:00.000Z'
        },
        {
          id: 'legacy-tk-non-uuid',
          transcript_id: 'legacy-tr-non-uuid',
          title: 'WiFi auth failure',
          description: 'Office WiFi drops after sleep',
          category: 'Networking',
          priority: 'Medium',
          status: 'Open',
          created_at: '2026-01-02T10:05:00.000Z'
        },
        {
          title: 'Battery replacement needed',
          description: 'Battery lasts under 30 minutes',
          category: 'Hardware',
          priority: 'Low',
          status: 'Open',
          created_at: '2026-01-03T10:05:00.000Z'
        }
      ],
      audit_logs: [
        {
          id: existingValidAuditId,
          ticket_id: existingValidTicketId,
          ticket_number: 'SMD-LEGACY-100',
          action: 'LEGACY_CREATED',
          actor: 'Legacy System',
          details: 'Created ticket with user@example.com',
          created_at: '2026-01-01T10:05:00.000Z'
        },
        {
          id: 'legacy-audit-non-uuid',
          ticket_id: 'legacy-tk-non-uuid',
          action: 'LEGACY_ROUTED',
          actor: 'Legacy Router',
          details: 'Routed to Networking',
          created_at: '2026-01-02T10:06:00.000Z'
        },
        {
          action: 'LEGACY_NOTE',
          actor: 'Legacy System',
          details: 'Audit without explicit ID',
          created_at: '2026-01-03T10:06:00.000Z'
        }
      ],
      broadcasts: [
        {
          id: 'legacy-bc-non-uuid',
          title: 'Planned Maintenance',
          message: 'Email maintenance window tonight',
          severity: 'Info',
          affected_service: 'Email',
          created_at: '2026-01-04T08:00:00.000Z'
        },
        {
          title: 'No-ID Outage Notice',
          message: 'VPN gateway degraded',
          severity: 'High',
          affected_service: 'VPN',
          created_at: '2026-01-04T09:00:00.000Z'
        }
      ]
    };

    fs.writeFileSync(sourcePath, JSON.stringify(payload, null, 2), 'utf-8');

    const auditBefore = Number((await query('SELECT COUNT(*) AS c FROM audit_logs')).rows[0].c);

    // First run imports every synthetic legacy row
    const first = await migrateJsonFile(sourcePath);
    assert.equal(first.transcripts, 3);
    assert.equal(first.tickets, 3);
    assert.equal(first.slaRecords, 3);
    assert.equal(first.auditLogs, 3);
    assert.equal(first.notifications, 2);

    // Existing valid UUIDs are preserved verbatim
    assert.equal((await query('SELECT id FROM transcripts WHERE id = $1', [existingValidTranscriptId])).rowCount, 1);
    assert.equal((await query('SELECT id FROM tickets WHERE id = $1', [existingValidTicketId])).rowCount, 1);
    assert.equal((await query('SELECT id FROM audit_logs WHERE id = $1', [existingValidAuditId])).rowCount, 1);

    // Second run must insert zero duplicates across all tables
    const second = await migrateJsonFile(sourcePath);
    assert.equal(second.transcripts, 0);
    assert.equal(second.tickets, 0);
    assert.equal(second.slaRecords, 0);
    assert.equal(second.auditLogs, 0);
    assert.equal(second.notifications, 0);

    assert.equal(Number((await query('SELECT COUNT(*) AS c FROM transcripts')).rows[0].c), 3);
    assert.equal(Number((await query('SELECT COUNT(*) AS c FROM tickets')).rows[0].c), 3);
    assert.equal(Number((await query('SELECT COUNT(*) AS c FROM sla_records')).rows[0].c), 3);
    assert.equal(Number((await query('SELECT COUNT(*) AS c FROM sla_events')).rows[0].c), 3);
    assert.equal(Number((await query('SELECT COUNT(*) AS c FROM audit_logs')).rows[0].c), auditBefore + 3);
    assert.equal(Number((await query('SELECT COUNT(*) AS c FROM notifications')).rows[0].c), 2);

    // Verify PII redaction and preserved relationship for non-UUID legacy ticket -> transcript
    const nonUuidTranscript = await query('SELECT id FROM transcripts WHERE file_name = $1', ['non_uuid.mp3']);
    const nonUuidTicket = await query('SELECT transcript_id, ticket_number FROM tickets WHERE title = $1', ['WiFi auth failure']);
    assert.equal(nonUuidTicket.rows[0].transcript_id, nonUuidTranscript.rows[0].id);
    assert.match(nonUuidTicket.rows[0].ticket_number, /^SMD-LEG-[0-9A-F]{8}$/);

    const validTicket = await query('SELECT description FROM tickets WHERE id = $1', [existingValidTicketId]);
    assert.ok(!validTicket.rows[0].description.includes('user@example.com'));
  });
});
