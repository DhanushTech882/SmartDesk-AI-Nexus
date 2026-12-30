/**
 * Unified Migration Runner — supports BOTH SQLite (default dev) and PostgreSQL (future prod).
 *
 * Usage:
 *   node db/migrate.js            -> apply pending migrations
 *   node db/migrate.js --status   -> list applied vs pending migrations
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

const {
  getDbClient,
  getSqliteDbPath,
  getSqliteDb,
  getPool,
  withTransaction,
  closePool
} = require('./pool');

const PG_MIGRATIONS_DIR = path.join(__dirname, 'migrations');
const SQLITE_MIGRATIONS_DIR = path.join(__dirname, 'sqlite');

function getMigrationsDir() {
  return getDbClient() === 'postgres' ? PG_MIGRATIONS_DIR : SQLITE_MIGRATIONS_DIR;
}

function listMigrationFiles(dir = getMigrationsDir()) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
}

function getLocalMigrations(dir = getMigrationsDir()) {
  return listMigrationFiles(dir).map((version) => {
    const fullPath = path.join(dir, version);
    const sql = fs.readFileSync(fullPath, 'utf-8');
    const checksum = crypto.createHash('sha256').update(sql).digest('hex');
    return { version, checksum, fullPath };
  });
}

function redactErrorMessage(msg) {
  return String(msg || '')
    .replace(/postgres(?:ql)?:\/\/[^\s]+/gi, 'postgresql://[REDACTED]')
    .replace(/password\s*=\s*\S+/gi, 'password=[REDACTED]');
}

function buildMigrationStatusReport({ client, schemaMigrationsExists, localMigrations, appliedRows }) {
  const localMap = new Map(localMigrations.map((m) => [m.version, m]));
  const appliedMap = new Map(appliedRows.map((r) => [r.version, r]));

  const migrations = localMigrations.map((local) => {
    const applied = appliedMap.get(local.version);
    if (!applied) {
      return {
        version: local.version,
        status: 'PENDING',
        localChecksum: local.checksum,
        appliedChecksum: null,
        appliedAt: null
      };
    }
    const matches = applied.checksum === local.checksum;
    return {
      version: local.version,
      status: matches ? 'APPLIED' : 'CHECKSUM_MISMATCH',
      localChecksum: local.checksum,
      appliedChecksum: applied.checksum,
      appliedAt: applied.applied_at || null
    };
  });

  const unexpected = appliedRows
    .filter((row) => !localMap.has(row.version))
    .map((row) => ({
      version: row.version,
      status: 'UNEXPECTED',
      localChecksum: null,
      appliedChecksum: row.checksum || null,
      appliedAt: row.applied_at || null
    }));

  const checksumMismatches = migrations.filter((m) => m.status === 'CHECKSUM_MISMATCH');
  const pending = migrations.filter((m) => m.status === 'PENDING');
  const applied = migrations.filter((m) => m.status === 'APPLIED');

  return {
    readOnly: true,
    client,
    schemaMigrationsExists,
    migrations,
    unexpected,
    checksumMismatches,
    summary: {
      totalLocal: localMigrations.length,
      applied: applied.length,
      pending: pending.length,
      checksumMismatches: checksumMismatches.length,
      unexpected: unexpected.length
    }
  };
}

/**
 * Strictly read-only migration status inspection.
 * Never executes CREATE, ALTER, DROP, INSERT, UPDATE, DELETE, GRANT, or REVOKE.
 */
async function inspectMigrationStatus({
  client = getDbClient(),
  pool = null,
  migrationsDir = null,
  sqliteDbPath = null
} = {}) {
  const dir = migrationsDir || (client === 'postgres' ? PG_MIGRATIONS_DIR : SQLITE_MIGRATIONS_DIR);
  const localMigrations = getLocalMigrations(dir);

  if (client === 'sqlite') {
    const dbPath = sqliteDbPath || getSqliteDbPath();
    if (dbPath !== ':memory:' && !fs.existsSync(dbPath)) {
      return buildMigrationStatusReport({
        client: 'sqlite',
        schemaMigrationsExists: false,
        localMigrations,
        appliedRows: []
      });
    }

    const { DatabaseSync } = require('node:sqlite');
    const roDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const tbl = roDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
        .get();
      if (!tbl) {
        return buildMigrationStatusReport({
          client: 'sqlite',
          schemaMigrationsExists: false,
          localMigrations,
          appliedRows: []
        });
      }
      const rows = roDb
        .prepare('SELECT version, checksum, applied_at FROM schema_migrations ORDER BY version ASC')
        .all()
        .map((r) => ({ ...r }));
      return buildMigrationStatusReport({
        client: 'sqlite',
        schemaMigrationsExists: true,
        localMigrations,
        appliedRows: rows
      });
    } finally {
      roDb.close();
    }
  }

  const activePool = pool || getPool();
  const existsRes = await activePool.query(
    "SELECT to_regclass('public.schema_migrations') IS NOT NULL AS exists"
  );
  const schemaMigrationsExists = Boolean(existsRes.rows[0]?.exists);

  if (!schemaMigrationsExists) {
    return buildMigrationStatusReport({
      client: 'postgres',
      schemaMigrationsExists: false,
      localMigrations,
      appliedRows: []
    });
  }

  const appliedRes = await activePool.query(
    'SELECT version, checksum, applied_at FROM public.schema_migrations ORDER BY version ASC'
  );
  return buildMigrationStatusReport({
    client: 'postgres',
    schemaMigrationsExists: true,
    localMigrations,
    appliedRows: appliedRes.rows
  });
}

async function getAppliedMigrations() {
  if (getDbClient() === 'sqlite') {
    const db = getSqliteDb();
    const rows = db.prepare('SELECT version, checksum, applied_at FROM schema_migrations ORDER BY version ASC').all();
    return new Map(rows.map((r) => [r.version, { ...r }]));
  }

  await getPool().query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    TEXT PRIMARY KEY,
      checksum   TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  const res = await getPool().query('SELECT version, checksum, applied_at FROM schema_migrations ORDER BY version ASC');
  return new Map(res.rows.map((r) => [r.version, r]));
}

async function runMigrations() {
  if (getDbClient() === 'sqlite') {
    // getSqliteDb() runs pending SQLite migrations atomically via schema_migrations
    getSqliteDb();
    const applied = await getAppliedMigrations();
    return Array.from(applied.keys()).map((version) => ({ version, status: 'applied' }));
  }

  const files = listMigrationFiles();
  const applied = await getAppliedMigrations();
  const results = [];

  for (const file of files) {
    const fullPath = path.join(PG_MIGRATIONS_DIR, file);
    const sql = fs.readFileSync(fullPath, 'utf-8');
    const checksum = crypto.createHash('sha256').update(sql).digest('hex');

    if (applied.has(file)) {
      const prev = applied.get(file);
      if (prev.checksum !== checksum) {
        throw new Error(`Migration checksum mismatch for ${file}. Never edit an already-applied migration; create a new migration file instead.`);
      }
      results.push({ version: file, status: 'skipped' });
      continue;
    }

    await withTransaction(async (client) => {
      await client.query(sql);
      await client.query(
        'INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)',
        [file, checksum]
      );
    });
    results.push({ version: file, status: 'applied' });
  }

  return results;
}

if (require.main === module) {
  const isStatus = process.argv.includes('--status');
  (async () => {
    try {
      const client = getDbClient();
      console.log(`Database client: ${client}${client === 'sqlite' ? ` (${getSqliteDbPath()})` : ''}`);
      if (isStatus) {
        const report = await inspectMigrationStatus({ client });
        console.log(`Read-only mode: ${report.readOnly}`);
        console.log(`schema_migrations exists: ${report.schemaMigrationsExists}`);
        for (const m of report.migrations) {
          console.log(`[${m.status}] ${m.version}`);
          if (m.status === 'CHECKSUM_MISMATCH') {
            console.log(`  expected checksum: ${m.localChecksum}`);
            console.log(`  applied checksum:  ${m.appliedChecksum}`);
          }
        }
        for (const u of report.unexpected) {
          console.log(`[${u.status}] ${u.version} (checksum: ${u.appliedChecksum})`);
        }
        console.log(JSON.stringify({ summary: report.summary }));
        if (report.summary.checksumMismatches > 0 || report.summary.unexpected > 0) {
          process.exitCode = 1;
        }
      } else {
        const results = await runMigrations();
        for (const r of results) {
          console.log(`[${r.status.toUpperCase()}] ${r.version}`);
        }
        console.log('Migrations complete.');
      }
    } catch (err) {
      console.error('Migration failed:', redactErrorMessage(err.message));
      process.exitCode = 1;
    } finally {
      await closePool();
    }
  })();
}

module.exports = {
  runMigrations,
  getAppliedMigrations,
  getLocalMigrations,
  inspectMigrationStatus
};
