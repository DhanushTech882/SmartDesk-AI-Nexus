/**
 * Centralized Database Adapter — Single Source of Truth for SmartDesk AI Backend.
 *
 * Default (temporary development setup): SQLite via built-in `node:sqlite` (`DatabaseSync`)
 *   DB file: backend/data/smartdesk.db (override with SQLITE_DB_PATH)
 *
 * Future migration path: set DB_CLIENT=postgres and DATABASE_URL=postgresql://...
 *   Both modes expose the exact same async API:
 *     { getDbClient, getSqliteDbPath, query, withTransaction, checkHealth, closePool, ensureInitialized }
 *
 * IMPORTANT: Never mixes SQLite, PostgreSQL, or JSON-file persistence at runtime.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_SQLITE_PATH = path.resolve(__dirname, '..', 'data', 'smartdesk.db');
const SQLITE_MIGRATIONS_DIR = path.join(__dirname, 'sqlite');

let sqliteDb = null;
let sqlitePathInUse = null;
let sqliteInitialized = false;
let pgPool = null;
let txDepth = 0;

function getDbClient() {
  const configured = (process.env.DB_CLIENT || '').trim().toLowerCase();
  if (configured === 'postgres' || configured === 'postgresql' || configured === 'pg') {
    return 'postgres';
  }
  return 'sqlite';
}

function getSqliteDbPath() {
  const configured = process.env.SQLITE_DB_PATH;
  if (!configured || !configured.trim()) return DEFAULT_SQLITE_PATH;
  if (configured === ':memory:') return ':memory:';
  return path.resolve(configured);
}

/**
 * Translates PostgreSQL-style $1, $2 positional placeholders to SQLite `?`
 * and normalizes parameters (booleans -> 1/0, undefined -> null, Date -> ISO string).
 */
function prepareSqliteQuery(sql, params = []) {
  const bound = [];
  const translated = String(sql).replace(/\$(\d+)/g, (_, numStr) => {
    const idx = Number(numStr) - 1;
    const val = params[idx];
    if (typeof val === 'boolean') bound.push(val ? 1 : 0);
    else if (val === undefined) bound.push(null);
    else if (val instanceof Date) bound.push(val.toISOString());
    else bound.push(val);
    return '?';
  });

  // If no $n placeholders were used, pass params directly (supports native ? placeholders)
  if (bound.length === 0 && params.length > 0) {
    for (const val of params) {
      if (typeof val === 'boolean') bound.push(val ? 1 : 0);
      else if (val === undefined) bound.push(null);
      else if (val instanceof Date) bound.push(val.toISOString());
      else bound.push(val);
    }
  }

  return { sql: translated, params: bound };
}

function mapSqliteError(err) {
  if (!err || !err.message) return err;
  const msg = String(err.message);
  if (/UNIQUE constraint failed/i.test(msg)) {
    err.code = '23505';
  } else if (/FOREIGN KEY constraint failed/i.test(msg)) {
    err.code = '23503';
  } else if (/CHECK constraint failed/i.test(msg)) {
    err.code = '23514';
  } else if (/NOT NULL constraint failed/i.test(msg)) {
    err.code = '23502';
  }
  return err;
}

function cloneRow(row) {
  if (!row || typeof row !== 'object') return row;
  // node:sqlite returns null-prototype objects; convert to plain JS objects
  return { ...row };
}

function runSqliteMigrationsSync(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    TEXT PRIMARY KEY,
      checksum   TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
  `);

  if (!fs.existsSync(SQLITE_MIGRATIONS_DIR)) return [];
  const files = fs.readdirSync(SQLITE_MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  const getExisting = db.prepare('SELECT checksum FROM schema_migrations WHERE version = ?');
  const insertMig = db.prepare('INSERT INTO schema_migrations (version, checksum) VALUES (?, ?)');
  const applied = [];

  for (const file of files) {
    const fullPath = path.join(SQLITE_MIGRATIONS_DIR, file);
    const sql = fs.readFileSync(fullPath, 'utf-8');
    const checksum = crypto.createHash('sha256').update(sql).digest('hex');
    const row = getExisting.get(file);
    if (row) {
      if (row.checksum !== checksum) {
        throw new Error(`SQLite migration checksum mismatch for ${file}. Create a new migration file instead of editing applied ones.`);
      }
      applied.push({ version: file, status: 'skipped' });
      continue;
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(sql);
      insertMig.run(file, checksum);
      db.exec('COMMIT');
      applied.push({ version: file, status: 'applied' });
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch (_) {}
      throw err;
    }
  }
  return applied;
}

function getSqliteDb() {
  const targetPath = getSqliteDbPath();
  if (sqliteDb && sqlitePathInUse === targetPath) {
    if (!sqliteInitialized) {
      runSqliteMigrationsSync(sqliteDb);
      sqliteInitialized = true;
    }
    return sqliteDb;
  }

  // Close previous connection if path changed (e.g. across isolated test suites)
  if (sqliteDb) {
    try { sqliteDb.close(); } catch (_) {}
    sqliteDb = null;
    sqliteInitialized = false;
  }

  if (targetPath !== ':memory:') {
    const dir = path.dirname(targetPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  }

  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(targetPath);
  db.exec('PRAGMA foreign_keys = ON;');
  if (targetPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
  }
  db.exec('PRAGMA busy_timeout = 5000;');

  sqliteDb = db;
  sqlitePathInUse = targetPath;
  runSqliteMigrationsSync(db);
  sqliteInitialized = true;
  return db;
}

function execSqlite(text, params = []) {
  const db = getSqliteDb();
  const { sql, params: bound } = prepareSqliteQuery(text, params);
  const trimmed = sql.trim();
  const returnsRows = /^(SELECT|WITH|PRAGMA)\b/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed);

  try {
    const stmt = db.prepare(sql);
    if (returnsRows) {
      const rows = stmt.all(...bound).map(cloneRow);
      return { rows, rowCount: rows.length };
    }
    const info = stmt.run(...bound);
    return {
      rows: [],
      rowCount: Number(info.changes || 0),
      lastInsertRowid: info.lastInsertRowid
    };
  } catch (err) {
    throw mapSqliteError(err);
  }
}

function loadPgSslCa(caPathRaw) {
  const resolvedPath = path.resolve(caPathRaw);
  if (!fs.existsSync(resolvedPath)) {
    const err = new Error(`PostgreSQL SSL CA certificate file not found at ${resolvedPath}.`);
    err.code = 'PG_SSL_CA_NOT_FOUND';
    throw err;
  }
  let stats;
  try {
    stats = fs.statSync(resolvedPath);
  } catch (statErr) {
    const err = new Error(`Unable to read PostgreSQL SSL CA certificate file at ${resolvedPath}: ${statErr.code || statErr.message}`);
    err.code = 'PG_SSL_CA_INVALID';
    throw err;
  }
  if (!stats.isFile()) {
    const err = new Error(`PostgreSQL SSL CA certificate path at ${resolvedPath} is not a file.`);
    err.code = 'PG_SSL_CA_INVALID';
    throw err;
  }
  const caCert = fs.readFileSync(resolvedPath, 'utf8');
  if (!caCert || !caCert.includes('BEGIN CERTIFICATE')) {
    const err = new Error(`PostgreSQL SSL CA certificate file at ${resolvedPath} is empty or invalid (missing PEM BEGIN CERTIFICATE header).`);
    err.code = 'PG_SSL_CA_INVALID';
    throw err;
  }
  return caCert;
}

function buildPgSslConfig(env = process.env) {
  if (env.PG_SSL !== 'true') {
    return false;
  }
  const caPathRaw = (env.PG_SSL_CA_PATH || '').trim();
  if (caPathRaw) {
    return {
      ca: loadPgSslCa(caPathRaw),
      rejectUnauthorized: true
    };
  }
  return {
    rejectUnauthorized: env.PG_SSL_REJECT_UNAUTHORIZED !== 'false'
  };
}

function redactErrorMessage(msg) {
  return String(msg || '')
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgresql://[REDACTED]')
    .replace(/password\s*=\s*\S+/gi, 'password=[REDACTED]');
}

function buildPgPoolConfig(env = process.env) {
  return {
    connectionString: env.DATABASE_URL,
    max: Number(env.PG_POOL_MAX || 20),
    idleTimeoutMillis: Number(env.PG_IDLE_TIMEOUT_MS || 30000),
    connectionTimeoutMillis: Number(env.PG_CONNECTION_TIMEOUT_MS || 10000),
    ssl: buildPgSslConfig(env),
    options: '-c timezone=UTC'
  };
}

function getPgPool() {
  if (pgPool) return pgPool;
  if (!process.env.DATABASE_URL) {
    const err = new Error('DATABASE_URL environment variable is required when DB_CLIENT=postgres.');
    err.code = 'DB_NOT_CONFIGURED';
    throw err;
  }
  const { Pool } = require('pg');
  pgPool = new Pool(buildPgPoolConfig(process.env));
  pgPool.on('error', (err) => {
    console.error(JSON.stringify({
      level: 'error',
      event: 'pg_pool_idle_error',
      code: err?.code || 'UNKNOWN',
      message: redactErrorMessage(err?.message)
    }));
  });
  return pgPool;
}

function getPool() {
  if (getDbClient() === 'postgres') return getPgPool();
  return getSqliteDb();
}

function setPool(customPool) {
  if (getDbClient() === 'postgres') pgPool = customPool;
  else {
    sqliteDb = customPool;
    sqlitePathInUse = customPool ? getSqliteDbPath() : null;
    sqliteInitialized = false;
  }
}

async function query(text, params = []) {
  if (getDbClient() === 'postgres') {
    return getPgPool().query(text, params);
  }
  return execSqlite(text, params);
}

/**
 * Executes a callback inside an atomic transaction.
 * SQLite: uses BEGIN IMMEDIATE / SAVEPOINT for nesting + ROLLBACK on error.
 * PostgreSQL: uses BEGIN / COMMIT / ROLLBACK on a pooled client.
 */
async function withTransaction(fn) {
  if (getDbClient() === 'postgres') {
    const activePool = getPgPool();
    const client = await activePool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL TIME ZONE 'UTC'");
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  const db = getSqliteDb();
  const isRoot = txDepth === 0;
  const savepoint = `sp_${txDepth}`;
  const txClient = {
    query: async (sql, params = []) => execSqlite(sql, params)
  };

  if (isRoot) db.exec('BEGIN IMMEDIATE');
  else db.exec(`SAVEPOINT ${savepoint}`);
  txDepth += 1;

  try {
    const result = await fn(txClient);
    txDepth -= 1;
    if (isRoot) db.exec('COMMIT');
    else db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    return result;
  } catch (err) {
    txDepth -= 1;
    try {
      if (isRoot) db.exec('ROLLBACK');
      else {
        db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      }
    } catch (_) {}
    throw err;
  }
}

async function ensureInitialized() {
  if (getDbClient() === 'sqlite') {
    getSqliteDb();
    return { client: 'sqlite', path: getSqliteDbPath() };
  }
  const { runMigrations } = require('./migrate');
  await runMigrations();
  return { client: 'postgres' };
}

async function checkHealth() {
  const client = getDbClient();
  try {
    if (client === 'postgres') {
      if (!process.env.DATABASE_URL && !pgPool) {
        return { ok: false, client, error: 'DATABASE_URL not configured' };
      }
      const res = await query('SELECT 1 AS ok, NOW() AS server_time_utc');
      return { ok: true, client, serverTimeUtc: res.rows[0]?.server_time_utc };
    }
    const db = getSqliteDb();
    const row = db.prepare("SELECT 1 AS ok, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS server_time_utc").get();
    return { ok: row?.ok === 1, client, serverTimeUtc: row?.server_time_utc };
  } catch (err) {
    return { ok: false, client, error: err.code || err.message };
  }
}

async function closePool() {
  if (pgPool) {
    const p = pgPool;
    pgPool = null;
    await p.end();
  }
  if (sqliteDb) {
    try { sqliteDb.close(); } catch (_) {}
    sqliteDb = null;
    sqlitePathInUse = null;
    sqliteInitialized = false;
    txDepth = 0;
  }
}

module.exports = {
  DEFAULT_SQLITE_PATH,
  getDbClient,
  getSqliteDbPath,
  getSqliteDb,
  getPool,
  setPool,
  buildPgSslConfig,
  buildPgPoolConfig,
  redactErrorMessage,
  query,
  withTransaction,
  ensureInitialized,
  runSqliteMigrationsSync,
  checkHealth,
  closePool
};
