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

function listMigrationFiles() {
  const dir = getMigrationsDir();
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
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
        const files = listMigrationFiles();
        const applied = await getAppliedMigrations();
        for (const f of files) {
          console.log(`${applied.has(f) ? '[APPLIED]' : '[PENDING]'} ${f}`);
        }
      } else {
        const results = await runMigrations();
        for (const r of results) {
          console.log(`[${r.status.toUpperCase()}] ${r.version}`);
        }
        console.log('Migrations complete.');
      }
    } catch (err) {
      console.error('Migration failed:', err.message);
      process.exitCode = 1;
    } finally {
      await closePool();
    }
  })();
}

module.exports = { runMigrations, getAppliedMigrations };
