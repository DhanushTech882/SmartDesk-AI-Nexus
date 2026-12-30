const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { getLocalMigrations, inspectMigrationStatus } = require('../db/migrate');

const PG_MIGRATIONS_DIR = path.resolve(__dirname, '..', 'db', 'migrations');
const FORBIDDEN_SQL_RE = /\b(CREATE|ALTER|DROP|INSERT|UPDATE|DELETE|GRANT|REVOKE|TRUNCATE)\b/i;

function assertReadOnlySql(queries) {
  for (const sql of queries) {
    assert.equal(
      FORBIDDEN_SQL_RE.test(sql),
      false,
      `Detected non-read-only SQL statement during status inspection: ${sql}`
    );
  }
}

test('Read-only migration status inspection (PostgreSQL & SQLite)', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartdesk-mig-status-test-'));

  t.after(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (_) {}
  });

  await t.test('PostgreSQL: when schema_migrations does not exist, reports 001-004 PENDING with only to_regclass query', async () => {
    const executedSql = [];
    const mockPool = {
      async query(sql) {
        executedSql.push(sql);
        assert.ok(sql.includes("to_regclass('public.schema_migrations')"));
        return { rows: [{ exists: false }] };
      }
    };

    const report = await inspectMigrationStatus({
      client: 'postgres',
      pool: mockPool,
      migrationsDir: PG_MIGRATIONS_DIR
    });

    assertReadOnlySql(executedSql);
    assert.equal(executedSql.length, 1);
    assert.equal(report.readOnly, true);
    assert.equal(report.schemaMigrationsExists, false);
    assert.deepEqual(
      report.migrations.map((m) => m.version),
      [
        '001_initial_schema.sql',
        '002_seed_roles.sql',
        '003_incident_groups_and_sla_events.sql',
        '004_registration_email_verification.sql',
        '005_enterprise_ticket_workflow.sql',
        '006_password_reset_otps.sql'
      ]
    );
    assert.equal(report.migrations.every((m) => m.status === 'PENDING'), true);
    assert.deepEqual(report.summary, {
      totalLocal: 6,
      applied: 0,
      pending: 6,
      checksumMismatches: 0,
      unexpected: 0
    });
    assert.deepEqual(report.unexpected, []);
    assert.deepEqual(report.checksumMismatches, []);
  });

  await t.test('PostgreSQL: when all local migrations match applied checksums, reports APPLIED read-only', async () => {
    const local = getLocalMigrations(PG_MIGRATIONS_DIR);
    const executedSql = [];
    const mockPool = {
      async query(sql) {
        executedSql.push(sql);
        if (sql.includes('to_regclass')) {
          return { rows: [{ exists: true }] };
        }
        return {
          rows: local.map((m) => ({
            version: m.version,
            checksum: m.checksum,
            applied_at: '2026-12-29T00:00:00.000Z'
          }))
        };
      }
    };

    const report = await inspectMigrationStatus({
      client: 'postgres',
      pool: mockPool,
      migrationsDir: PG_MIGRATIONS_DIR
    });

    assertReadOnlySql(executedSql);
    assert.equal(executedSql.length, 2);
    assert.equal(report.readOnly, true);
    assert.equal(report.schemaMigrationsExists, true);
    assert.equal(report.migrations.every((m) => m.status === 'APPLIED'), true);
    assert.deepEqual(report.summary, {
      totalLocal: 6,
      applied: 6,
      pending: 0,
      checksumMismatches: 0,
      unexpected: 0
    });
  });

  await t.test('PostgreSQL: detects checksum mismatches, pending files, and unexpected DB records', async () => {
    const local = getLocalMigrations(PG_MIGRATIONS_DIR);
    const executedSql = [];
    const mockPool = {
      async query(sql) {
        executedSql.push(sql);
        if (sql.includes('to_regclass')) {
          return { rows: [{ exists: true }] };
        }
        return {
          rows: [
            {
              version: local[0].version,
              checksum: local[0].checksum,
              applied_at: '2026-12-29T00:00:00.000Z'
            },
            {
              version: local[1].version,
              checksum: '000000000000000000000000000000000000000000000000000000000000dead',
              applied_at: '2026-12-29T00:01:00.000Z'
            },
            {
              version: '999_unknown_manual.sql',
              checksum: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              applied_at: '2026-12-29T00:02:00.000Z'
            }
          ]
        };
      }
    };

    const report = await inspectMigrationStatus({
      client: 'postgres',
      pool: mockPool,
      migrationsDir: PG_MIGRATIONS_DIR
    });

    assertReadOnlySql(executedSql);
    assert.equal(report.migrations[0].status, 'APPLIED');
    assert.equal(report.migrations[1].status, 'CHECKSUM_MISMATCH');
    assert.equal(report.migrations[1].localChecksum, local[1].checksum);
    assert.equal(report.migrations[1].appliedChecksum.endsWith('dead'), true);
    assert.equal(report.migrations[2].status, 'PENDING');
    assert.equal(report.migrations[3].status, 'PENDING');
    assert.equal(report.unexpected.length, 1);
    assert.equal(report.unexpected[0].version, '999_unknown_manual.sql');
    assert.deepEqual(report.summary, {
      totalLocal: 6,
      applied: 1,
      pending: 4,
      checksumMismatches: 1,
      unexpected: 1
    });
  });

  await t.test('SQLite: missing schema_migrations table reports PENDING without creating table', async () => {
    const { DatabaseSync } = require('node:sqlite');
    const tempDb = path.join(tmpDir, 'empty_no_schema_migrations.db');
    const db = new DatabaseSync(tempDb);
    db.exec('CREATE TABLE dummy (id INTEGER PRIMARY KEY);');
    db.close();

    const report = await inspectMigrationStatus({
      client: 'sqlite',
      sqliteDbPath: tempDb
    });

    assert.equal(report.readOnly, true);
    assert.equal(report.schemaMigrationsExists, false);
    assert.ok(report.migrations.length >= 1);
    assert.equal(report.migrations.every((m) => m.status === 'PENDING'), true);

    // Confirm schema_migrations was NOT created
    const verifyDb = new DatabaseSync(tempDb, { readOnly: true });
    const tbl = verifyDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
      .get();
    verifyDb.close();
    assert.equal(tbl, undefined);
  });

  await t.test('SQLite: nonexistent database file reports PENDING without creating file', async () => {
    const missingDb = path.join(tmpDir, 'does_not_exist.db');
    const report = await inspectMigrationStatus({
      client: 'sqlite',
      sqliteDbPath: missingDb
    });
    assert.equal(report.readOnly, true);
    assert.equal(report.schemaMigrationsExists, false);
    assert.equal(report.migrations.every((m) => m.status === 'PENDING'), true);
    assert.equal(fs.existsSync(missingDb), false);
  });
});
