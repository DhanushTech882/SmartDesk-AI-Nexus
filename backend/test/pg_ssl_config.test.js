const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  buildPgSslConfig,
  buildPgPoolConfig,
  redactErrorMessage,
  getDbClient,
  getPool,
  closePool
} = require('../db/pool');

const REPO_CA_CERT_PATH = path.resolve(__dirname, '..', 'certs', 'prod-ca-2021.crt');

test('PostgreSQL SSL CA Configuration & Existing Pool Behavior', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartdesk-pg-ssl-test-'));

  t.after(async () => {
    await closePool();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (_) {}
  });

  await t.test('PG_SSL unset or false disables SSL (preserves local non-SSL Postgres)', () => {
    assert.equal(buildPgSslConfig({}), false);
    assert.equal(buildPgSslConfig({ PG_SSL: 'false' }), false);
    assert.equal(
      buildPgSslConfig({ PG_SSL: 'false', PG_SSL_CA_PATH: REPO_CA_CERT_PATH }),
      false
    );
  });

  await t.test('PG_SSL=true without PG_SSL_CA_PATH preserves existing behavior', () => {
    assert.deepEqual(buildPgSslConfig({ PG_SSL: 'true' }), {
      rejectUnauthorized: true
    });
    assert.deepEqual(buildPgSslConfig({ PG_SSL: 'true', PG_SSL_CA_PATH: '   ' }), {
      rejectUnauthorized: true
    });
    assert.deepEqual(
      buildPgSslConfig({ PG_SSL: 'true', PG_SSL_REJECT_UNAUTHORIZED: 'false' }),
      { rejectUnauthorized: false }
    );
  });

  await t.test('PG_SSL=true with valid PG_SSL_CA_PATH loads CA and forces rejectUnauthorized=true', () => {
    const fakeCert = '-----BEGIN CERTIFICATE-----\nTEST_CERT_BODY_NOT_REAL\n-----END CERTIFICATE-----\n';
    const validCertPath = path.join(tmpDir, 'valid-ca.crt');
    fs.writeFileSync(validCertPath, fakeCert, 'utf8');

    const cfg = buildPgSslConfig({
      PG_SSL: 'true',
      PG_SSL_CA_PATH: validCertPath
    });
    assert.equal(cfg.rejectUnauthorized, true);
    assert.equal(cfg.ca, fakeCert);

    // Must not allow disabling verification when a CA path is supplied
    const cfgForced = buildPgSslConfig({
      PG_SSL: 'true',
      PG_SSL_CA_PATH: validCertPath,
      PG_SSL_REJECT_UNAUTHORIZED: 'false'
    });
    assert.equal(cfgForced.rejectUnauthorized, true);
    assert.equal(cfgForced.ca, fakeCert);
  });

  await t.test('PG_SSL=true with repo Supabase CA cert loads successfully without logging contents', () => {
    assert.equal(fs.existsSync(REPO_CA_CERT_PATH), true);
    const cfg = buildPgSslConfig({
      PG_SSL: 'true',
      PG_SSL_CA_PATH: REPO_CA_CERT_PATH
    });
    assert.equal(cfg.rejectUnauthorized, true);
    assert.equal(typeof cfg.ca, 'string');
    assert.equal(cfg.ca.includes('BEGIN CERTIFICATE'), true);
  });

  await t.test('PG_SSL=true with missing CA file fails with PG_SSL_CA_NOT_FOUND', () => {
    const missingPath = path.join(tmpDir, 'does-not-exist-ca.crt');
    assert.throws(
      () => buildPgSslConfig({ PG_SSL: 'true', PG_SSL_CA_PATH: missingPath }),
      (err) => err.code === 'PG_SSL_CA_NOT_FOUND' && err.message.includes('not found')
    );
  });

  await t.test('PG_SSL=true with empty or invalid CA file fails with PG_SSL_CA_INVALID without leaking content', () => {
    const emptyPath = path.join(tmpDir, 'empty-ca.crt');
    fs.writeFileSync(emptyPath, '', 'utf8');
    assert.throws(
      () => buildPgSslConfig({ PG_SSL: 'true', PG_SSL_CA_PATH: emptyPath }),
      (err) => err.code === 'PG_SSL_CA_INVALID'
    );

    const secretMarker = 'DO_NOT_LEAK_THIS_CONTENT_MARKER';
    const invalidPath = path.join(tmpDir, 'invalid-ca.crt');
    fs.writeFileSync(invalidPath, secretMarker, 'utf8');
    assert.throws(
      () => buildPgSslConfig({ PG_SSL: 'true', PG_SSL_CA_PATH: invalidPath }),
      (err) => err.code === 'PG_SSL_CA_INVALID' && !err.message.includes(secretMarker)
    );

    // Directory path rejected cleanly
    assert.throws(
      () => buildPgSslConfig({ PG_SSL: 'true', PG_SSL_CA_PATH: tmpDir }),
      (err) => err.code === 'PG_SSL_CA_INVALID' && err.message.includes('not a file')
    );
  });

  await t.test('buildPgPoolConfig keeps UTC timezone option, pool tuning, and SSL config', () => {
    const poolCfg = buildPgPoolConfig({
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/testdb',
      PG_POOL_MAX: '5',
      PG_IDLE_TIMEOUT_MS: '15000',
      PG_CONNECTION_TIMEOUT_MS: '8000',
      PG_SSL: 'true',
      PG_SSL_CA_PATH: REPO_CA_CERT_PATH
    });
    assert.equal(poolCfg.max, 5);
    assert.equal(poolCfg.idleTimeoutMillis, 15000);
    assert.equal(poolCfg.connectionTimeoutMillis, 8000);
    assert.equal(poolCfg.options, '-c timezone=UTC');
    assert.equal(poolCfg.ssl.rejectUnauthorized, true);
    assert.equal(poolCfg.ssl.ca.includes('BEGIN CERTIFICATE'), true);

    const defaults = buildPgPoolConfig({
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/testdb'
    });
    assert.equal(defaults.max, 20);
    assert.equal(defaults.idleTimeoutMillis, 30000);
    assert.equal(defaults.connectionTimeoutMillis, 10000);
    assert.equal(defaults.ssl, false);
    assert.equal(defaults.options, '-c timezone=UTC');

    const overridden = buildPgPoolConfig({
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/testdb',
      PG_CONNECTION_TIMEOUT_MS: '15000'
    });
    assert.equal(overridden.connectionTimeoutMillis, 15000);
  });

  await t.test('redactErrorMessage strips URIs and passwords from pool error logs', () => {
    const uriErr = 'Connection failed for postgresql://secret_user:s3cr3t!@db.example.com:5432/postgres';
    const redactedUri = redactErrorMessage(uriErr);
    assert.ok(!redactedUri.includes('s3cr3t'));
    assert.ok(!redactedUri.includes('secret_user'));
    assert.ok(redactedUri.includes('postgresql://[REDACTED]'));

    const pwErr = 'auth failed: password=my-super-secret-value host=localhost';
    const redactedPw = redactErrorMessage(pwErr);
    assert.ok(!redactedPw.includes('my-super-secret-value'));
    assert.ok(redactedPw.includes('password=[REDACTED]'));
  });

  await t.test('getPool throws DB_NOT_CONFIGURED when DB_CLIENT=postgres without DATABASE_URL', () => {
    const prevClient = process.env.DB_CLIENT;
    const prevUrl = process.env.DATABASE_URL;
    try {
      process.env.DB_CLIENT = 'postgres';
      delete process.env.DATABASE_URL;
      assert.equal(getDbClient(), 'postgres');
      assert.throws(() => getPool(), (err) => err.code === 'DB_NOT_CONFIGURED');
    } finally {
      if (prevClient === undefined) delete process.env.DB_CLIENT;
      else process.env.DB_CLIENT = prevClient;
      if (prevUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevUrl;
    }
  });

  await t.test('getDbClient defaults to sqlite when DB_CLIENT is unset', () => {
    const prevClient = process.env.DB_CLIENT;
    try {
      delete process.env.DB_CLIENT;
      assert.equal(getDbClient(), 'sqlite');
    } finally {
      if (prevClient === undefined) delete process.env.DB_CLIENT;
      else process.env.DB_CLIENT = prevClient;
    }
  });
});
