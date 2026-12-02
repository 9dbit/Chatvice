import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { sealBackupFile, runPostgres } from './database-backup.mjs';
import { RESTORE_PROFILES, MAIL_PRE_AUTH_MIGRATIONS, MAIL_PRE_AUTH_TABLES, parseRestoreConfig, isolatedEnvironment, inspectArchiveCatalog, runRestoreCheck } from './database-restore-check.mjs';

const testKey = 'c3'.repeat(32);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const identifier = name => `"${name.replaceAll('"', '""')}"`;
const binaries = {
  initdb: process.env.PG_INITDB_BIN || 'initdb', server: process.env.PG_SERVER_BIN || 'postgres',
  restore: process.env.PG_RESTORE_BIN || 'pg_restore', psql: process.env.PSQL_BIN || 'psql', dump: process.env.PG_DUMP_BIN || 'pg_dump',
};
function fixtureEnv(overrides = {}) {
  return { BACKUP_OPERATION: 'restore-isolated', BACKUP_ENCRYPTION_KEY: testKey, BACKUP_SCOPE: 'synthetic-core',
    BACKUP_OBJECT_PREFIX: 'database-backups/v1/', BACKUP_STORAGE_PRIVATE: 'confirmed', BACKUP_S3_ENDPOINT: 'https://storage.example.invalid',
    BACKUP_S3_BUCKET: 'synthetic-backup-bucket', BACKUP_S3_REGION: 'us-east-1', BACKUP_S3_URL_STYLE: 'virtual',
    BACKUP_S3_ACCESS_KEY_ID: 'synthetic-access-key', BACKUP_S3_SECRET_ACCESS_KEY: 'synthetic-storage-secret',
    BACKUP_MAX_BYTES: String(16 * 1024 * 1024), BACKUP_TIMEOUT_MS: '60000',
    BACKUP_RESTORE_PROFILE: 'core', BACKUP_RESTORE_ID: '2026-12-02T01-02-03-004Z-11111111-1111-4111-8111-111111111111',
    BACKUP_RESTORE_MANIFEST_SHA256: 'a1'.repeat(32), BACKUP_RESTORE_ENCRYPTED_SHA256: 'b2'.repeat(32), BACKUP_RESTORE_PLAINTEXT_SHA256: 'd4'.repeat(32),
    PG_INITDB_BIN: binaries.initdb, PG_SERVER_BIN: binaries.server, PG_RESTORE_BIN: binaries.restore, PSQL_BIN: binaries.psql,
    ...overrides };
}
async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 'cvrestore-test-')); await chmod(path, 0o700);
  t.after(() => rm(path, { recursive: true, force: true })); return path;
}
function inMemoryStorage(objects, calls = []) {
  return {
    async get(key) { calls.push(key); const bytes = objects.get(key); if (!bytes) throw Error('Fixture object absent'); return { body: Readable.from([bytes]), length: bytes.length }; },
    put() { assert.fail('A recovery check must never write storage objects'); },
  };
}
async function envelope(t, plain, profile = 'core') {
  const root = await directory(t), input = join(root, 'input.dump'), output = join(root, 'output.cvpg');
  await writeFile(input, plain, { mode: 0o600 });
  const integrity = await sealBackupFile(input, output, testKey);
  const backupId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`;
  const scope = `synthetic-${profile}`;
  const manifest = { version: 2, backupId, scope, createdAt: new Date().toISOString(), format: 'postgresql-custom', encryption: 'AES-256-GCM',
    clientMajor: 18, serverMajor: 18, archive: integrity.plain, encrypted: integrity.encrypted,
    readbackVerified: true, authenticationVerified: true, archiveDecoded: true, restoreTested: false };
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`), encrypted = await readFile(output);
  const key = `database-backups/v1/${scope}/${backupId}.cvpg`;
  const objects = new Map([[key, encrypted], [`${key}.json`, manifestBytes]]);
  const env = fixtureEnv({ BACKUP_SCOPE: scope, BACKUP_RESTORE_PROFILE: profile, BACKUP_RESTORE_ID: backupId,
    BACKUP_RESTORE_MANIFEST_SHA256: digest(manifestBytes), BACKUP_RESTORE_ENCRYPTED_SHA256: integrity.encrypted.sha256,
    BACKUP_RESTORE_PLAINTEXT_SHA256: integrity.plain.sha256 });
  return { root, key, objects, env, manifest, encrypted };
}

test('explicit operation, exact ID, pinned hashes, private storage and no external target are mandatory', () => {
  assert.equal(parseRestoreConfig(fixtureEnv()).profile, 'core');
  for (const overrides of [
    { BACKUP_OPERATION: '' }, { BACKUP_RESTORE_ID: 'latest' }, { BACKUP_RESTORE_ID: '../archive' }, { BACKUP_RESTORE_ID: '' },
    { BACKUP_RESTORE_PROFILE: 'unknown' }, { BACKUP_RESTORE_MANIFEST_SHA256: '' }, { BACKUP_RESTORE_ENCRYPTED_SHA256: 'invalid' },
    { BACKUP_RESTORE_PLAINTEXT_SHA256: '' }, { BACKUP_ENCRYPTION_KEY: '' }, { BACKUP_STORAGE_PRIVATE: '' },
    { RESTORE_DATABASE_URL: 'postgresql://someone:secret@example.invalid/production' }, { RESTORE_DATABASE_URL: '' },
    { BACKUP_RESTORE_DATABASE_URL: '' }, { BACKUP_RESTORE_HOST: 'localhost' }, { BACKUP_RESTORE_DATABASE: 'safe_test' }, { BACKUP_RESTORE_LATEST: 'false' },
    { BACKUP_S3_ENDPOINT: 'http://storage.example.invalid' }, { BACKUP_S3_BUCKET: 'synthetic.dotted.bucket' },
    { BACKUP_OBJECT_PREFIX: 'database-backups/../' }, { BACKUP_MAX_BYTES: String(1024 ** 3) },
  ]) assert.throws(() => parseRestoreConfig(fixtureEnv(overrides)), undefined, JSON.stringify(Object.keys(overrides)));
});

test('PostgreSQL environment is a fresh allowlist with private socket and no source, storage or loader credentials', () => {
  const env = isolatedEnvironment('/tmp/synthetic-private', 'restore_123_test', 'restore_owner');
  assert.equal(env.PGHOST, '/tmp/synthetic-private/socket'); assert.equal(env.PGDATABASE, 'restore_123_test');
  assert.equal(env.PGUSER, 'restore_owner'); assert.equal(env.HOME, '/tmp/synthetic-private');
  for (const name of ['DATABASE_URL', 'RESTORE_DATABASE_URL', 'PGHOSTADDR', 'PGSERVICE', 'PGPASSWORD', 'AWS_SECRET_ACCESS_KEY', 'BACKUP_ENCRYPTION_KEY', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'NODE_OPTIONS']) assert.equal(env[name], undefined);
  assert.equal(env.PGPASSFILE, '/dev/null'); assert.equal(env.PGSERVICEFILE, '/dev/null');
});

test('invalid selectors touch neither object storage nor local disk', async t => {
  const root = await directory(t); let calls = 0;
  await assert.rejects(runRestoreCheck(fixtureEnv({ BACKUP_RESTORE_ID: 'latest' }), { tempRoot: root, storage: { get() { calls++; } } }), /EXACT_BACKUP_ID_REQUIRED/);
  assert.equal(calls, 0); assert.deepEqual(await readdir(root), []);
});

test('TOC rejects outbound-capable objects and unsupported extensions before creating a cluster', () => {
  const header = '; Format: CUSTOM\n; TOC Entries: 2\n1; 1259 100 TABLE public fixture owner\n';
  assert.equal(inspectArchiveCatalog(header).tables, 1);
  for (const entry of ['SUBSCRIPTION - subscription owner', 'FOREIGN DATA WRAPPER - remote owner', 'FOREIGN TABLE public remote owner', 'SERVER - remote owner', 'USER MAPPING - mapping owner', 'EXTENSION - dblink owner']) {
    assert.throws(() => inspectArchiveCatalog(`${header}2; 1 2 ${entry}\n`), /RESTORE_(NETWORK_OBJECT|ARCHIVE_EXTENSION)_REFUSED/);
  }
});

test('manifest substitution, ciphertext tampering, wrong key and forged plaintext hashes fail before any PostgreSQL executable', async t => {
  const fixture = await envelope(t, randomBytes(2048));
  for (const mode of ['manifest', 'cipher', 'key', 'plain', 'scope', 'oversized']) {
    const tempRoot = await directory(t), objects = new Map(fixture.objects);
    let env = { ...fixture.env, PG_INITDB_BIN: '/does-not-exist', PG_SERVER_BIN: '/does-not-exist', PG_RESTORE_BIN: '/does-not-exist', PSQL_BIN: '/does-not-exist' };
    let expected = /RESTORE_OBJECT_HASH_MISMATCH/;
    if (mode === 'manifest') objects.set(`${fixture.key}.json`, Buffer.from('{}'));
    if (mode === 'cipher') { const bytes = Buffer.from(fixture.encrypted); bytes[30] ^= 1; objects.set(fixture.key, bytes); }
    if (mode === 'key') { env.BACKUP_ENCRYPTION_KEY = 'ff'.repeat(32); expected = /BACKUP_AUTHENTICATION_FAILED/; }
    if (mode === 'plain' || mode === 'scope') {
      const manifest = { ...fixture.manifest, ...(mode === 'scope' ? { scope: 'different-scope' } : { archive: { ...fixture.manifest.archive, sha256: '00'.repeat(32) } }) };
      const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`); objects.set(`${fixture.key}.json`, bytes); env.BACKUP_RESTORE_MANIFEST_SHA256 = digest(bytes);
      expected = /RESTORE_MANIFEST_(?:INTEGRITY_MISMATCH|INVALID)/;
    }
    if (mode === 'oversized') { objects.set(`${fixture.key}.json`, Buffer.alloc(16385)); expected = /RESTORE_OBJECT_SIZE_MISMATCH/; }
    const calls = [], events = [];
    await assert.rejects(runRestoreCheck(env, { storage: inMemoryStorage(objects, calls), tempRoot, log: event => events.push(event) }), expected, mode);
    assert.deepEqual(events, []); assert.deepEqual(await readdir(tempRoot), []); assert.ok(calls.length <= 2);
  }
});

const nativeAvailable = Object.values(binaries).every(binary => /\(PostgreSQL\) 18\./.test(spawnSync(binary, ['--version'], { encoding: 'utf8', env: { PATH: '/usr/lib/postgresql/18/bin:/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8' } }).stdout || ''));
if (process.env.BACKUP_REQUIRE_INTEGRATION === 'true') assert.ok(nativeAvailable, 'Native PostgreSQL 18 clients and server are required');

async function sourceCluster(t) {
  const root = await mkdtemp(join(tmpdir(), 'cvsource-test-')), data = join(root, 'data'), env = isolatedEnvironment(root, 'postgres', 'restore_admin');
  await chmod(root, 0o700);
  await mkdir(env.PGHOST, { mode: 0o700 });
  await runPostgres(binaries.initdb, ['--pgdata', data, '--username=restore_admin', '--auth-local=trust', '--auth-host=reject', '--encoding=UTF8', '--locale=C.UTF-8', '--no-instructions'], env);
  const child = spawn(binaries.server, ['-D', data, '-c', 'listen_addresses=', '-c', `unix_socket_directories=${env.PGHOST}`, '-c', 'shared_buffers=32MB'], { env, stdio: 'ignore', detached: true });
  let closed = false;
  const completed = new Promise(resolve => { child.once('error', () => { closed = true; resolve(); }); child.once('close', () => { closed = true; resolve(); }); });
  const stop = async () => { if (!closed) child.kill('SIGINT'); await Promise.race([completed, delay(5000, undefined, { ref: false })]); if (!closed) { process.kill(-child.pid, 'SIGKILL'); await completed; } };
  t.after(async () => { await stop(); await rm(root, { recursive: true, force: true }); });
  const query = async text => (await runPostgres(binaries.psql, ['-X', '-qAt', '--set=ON_ERROR_STOP=1', '--command', text], env)).text.trim();
  for (let attempt = 0; ; attempt++) {
    try { await query('SELECT 1'); break; } catch { if (closed || attempt > 100) throw Error('Synthetic source failed to start'); await delay(50); }
  }
  await query('CREATE DATABASE fixture_source_test'); env.PGDATABASE = 'fixture_source_test';
  return { root, query, env, stop };
}

async function sourceArchive(t, profile, { missing = false, invalidConstraint = false, senderUnverified = false, historyMismatch = false } = {}) {
  const source = await sourceCluster(t);
  for (const [name, columns] of Object.entries(RESTORE_PROFILES[profile])) {
    if (missing && name === Object.keys(RESTORE_PROFILES[profile])[0]) continue;
    await source.query(`CREATE TABLE ${identifier(name)} (${columns.map((column, i) => `${identifier(column)} text${i === 0 ? ' PRIMARY KEY' : ''}`).join(',')})`);
    if (name === 'mail_schema_migrations') {
      for (const [migration, hash] of Object.entries(MAIL_PRE_AUTH_MIGRATIONS)) {
        await source.query(`INSERT INTO mail_schema_migrations VALUES ('${migration}','${historyMismatch ? '0'.repeat(64) : hash}','synthetic_tenant','2026-12-01T00:00:00.000Z')`);
      }
    } else {
      const values = columns.map((column, i) => {
        if (profile === 'mail' && ((name === 'merchants' && column === 'id') || column === 'tenant_id')) return "'synthetic_tenant'";
        if (name === 'mail_domains' && column === 'domain') return "'chatvice.app'";
        if (name === 'mail_domains' && column === 'status') return senderUnverified ? "'pending'" : "'verified'";
        return `'synthetic_sensitive_value_${i}'`;
      });
      await source.query(`INSERT INTO ${identifier(name)} VALUES (${values.join(',')})`);
    }
  }
  const parent = profile === 'mail' ? 'supervisors' : 'fixture_parent', child = profile === 'mail' ? 'leads' : 'fixture_child';
  await source.query(`CREATE TABLE ${parent}(id integer PRIMARY KEY, payload text NOT NULL); CREATE TABLE ${child}(id integer PRIMARY KEY, parent_id integer, payload bytea); CREATE INDEX fixture_child_parent_idx ON ${child}(parent_id); INSERT INTO ${parent} VALUES (1,repeat('sensitive_fixture_payload',5000)); INSERT INTO ${child} VALUES(1,1,decode('00ff10','hex')); ALTER TABLE ${child} ADD CONSTRAINT fixture_parent_fk FOREIGN KEY(parent_id) REFERENCES ${parent}(id) NOT VALID`);
  if (invalidConstraint) await source.query(`ALTER TABLE ${child} DROP CONSTRAINT fixture_parent_fk; INSERT INTO ${child} VALUES(2,999,NULL); ALTER TABLE ${child} ADD CONSTRAINT fixture_parent_fk FOREIGN KEY(parent_id) REFERENCES ${parent}(id) NOT VALID`);
  // Replaying/validating archive-defined code must never regain the bootstrap superuser role.
  await source.query(`CREATE FUNCTION fixture_restore_role_guard(integer) RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN IF current_user <> 'restore_owner' THEN RAISE EXCEPTION 'restore role boundary failed'; END IF; RETURN true; END $$; ALTER TABLE ${child} ADD CONSTRAINT fixture_restore_role_check CHECK(fixture_restore_role_guard(id)) NOT VALID`);
  if (profile === 'mail') {
    for (const name of MAIL_PRE_AUTH_TABLES.filter(name => !Object.hasOwn(RESTORE_PROFILES.mail, name) && name !== parent && name !== child)) {
      await source.query(`CREATE TABLE ${identifier(name)}(id text PRIMARY KEY); INSERT INTO ${identifier(name)} VALUES('synthetic_sensitive_value')`);
    }
  }
  const dump = join(source.root, 'source.dump');
  await runPostgres(binaries.dump, ['--no-password', '--format=custom', '--compress=gzip:6', '--quote-all-identifiers'], source.env, { output: dump });
  const fixture = await envelope(t, await readFile(dump), profile);
  const proofQuery = `SELECT json_build_object('rows',(SELECT count(*) FROM ${child}),'validated',(SELECT convalidated FROM pg_constraint WHERE conname='fixture_parent_fk'))`;
  const unchanged = await source.query(proofQuery);
  return { ...fixture, source, unchanged, proofQuery };
}

test('actual PostgreSQL 18 archive restores both Core and Mail profiles with isolated reads and complete cleanup', { skip: !nativeAvailable, timeout: 120000 }, async t => {
  for (const profile of ['core', 'mail']) {
    const fixture = await sourceArchive(t, profile), tempRoot = await directory(t), events = [], calls = [];
    const env = { ...fixture.env, DATABASE_URL: 'postgresql://source_user:secret@192.0.2.1/production', PGHOST: '192.0.2.1',
      PGHOSTADDR: '192.0.2.1', PGDATABASE: 'production', PGUSER: 'production', PGPASSWORD: 'must_not_inherit', PGSERVICE: 'production',
      PGOPTIONS: '-c default_transaction_read_only=on', HOME: '/nonexistent', LD_PRELOAD: '/nonexistent', NODE_OPTIONS: '--invalid-option' };
    const result = await runRestoreCheck(env, { storage: inMemoryStorage(fixture.objects, calls), tempRoot, log: event => events.push(event) });
    assert.equal(result.restoreTested, true); assert.equal(result.socketOnly, true); assert.equal(result.sourceDatabaseConnected, false);
    assert.equal(result.tableCount, profile === 'mail' ? 20 : Object.keys(RESTORE_PROFILES[profile]).length + 2); assert.equal(result.invalidIndexes, 0);
    assert.equal(result.constraints.foreignKeys, 1); assert.equal(result.constraints.unvalidated, 2); assert.equal(result.constraints.validatedInRehearsal, 2);
    assert.equal(result.readPaths.length, Object.keys(RESTORE_PROFILES[profile]).length);
    assert.ok(result.tableRows.every(table => table.rows === (table.table === 'mail_schema_migrations' ? '8' : '1'))); assert.deepEqual(await readdir(tempRoot), []);
    if (profile === 'mail') {
      assert.equal(result.mailReadiness.migrationCount, 8); assert.equal(result.mailReadiness.migrationHistoryVerified, true);
      assert.equal(result.mailReadiness.distinctInitialTenants, 1); assert.equal(result.mailReadiness.recordedInitialTenantMerchantExists, true);
      assert.equal(result.mailReadiness.preAuthSchemaVerified, true); assert.equal(result.mailReadiness.preAuthHistoryReady, true); assert.equal(result.mailReadiness.customerAuthDeliveryReady, true);
    }
    assert.deepEqual(calls, [`${fixture.key}.json`, fixture.key]); assert.deepEqual(events.map(event => event.phase), ['archive-authenticated', 'archive-restored', 'complete']);
    assert.doesNotMatch(JSON.stringify(events), /synthetic_sensitive_value|sensitive_fixture_payload|synthetic_tenant|must_not_inherit|192\.0\.2\.1|synthetic-storage-secret|source_user/);
    assert.equal(await fixture.source.query(fixture.proofQuery), fixture.unchanged);
    await fixture.source.stop();
  }
});

test('Mail restore integrity is separate from unverified sender or mismatched migration readiness', { skip: !nativeAvailable, timeout: 120000 }, async t => {
  for (const mode of ['senderUnverified', 'historyMismatch']) {
    const fixture = await sourceArchive(t, 'mail', { [mode]: true }), tempRoot = await directory(t);
    const result = await runRestoreCheck(fixture.env, { storage: inMemoryStorage(fixture.objects), tempRoot });
    assert.equal(result.restoreTested, true); assert.equal(result.mailReadiness.customerAuthDeliveryReady, false);
    assert.equal(result.mailReadiness.migrationHistoryVerified, mode !== 'historyMismatch');
    assert.equal(result.mailReadiness.senderDomainVerified, mode !== 'senderUnverified');
    assert.deepEqual(await readdir(tempRoot), []); await fixture.source.stop();
  }
});

test('restorable archives missing required read paths or containing invalid existing FK rows do not pass the gate', { skip: !nativeAvailable, timeout: 120000 }, async t => {
  for (const mode of ['missing', 'invalidConstraint']) {
    const fixture = await sourceArchive(t, 'core', { [mode]: true }), tempRoot = await directory(t), events = [];
    await assert.rejects(runRestoreCheck(fixture.env, { storage: inMemoryStorage(fixture.objects), tempRoot, log: event => events.push(event) }),
      mode === 'missing' ? /RESTORE_REQUIRED_SCHEMA_MISSING/ : /POSTGRES_PROCESS_FAILED/);
    assert.ok(events.some(event => event.phase === 'archive-restored')); assert.ok(!events.some(event => event.phase === 'complete'));
    assert.deepEqual(await readdir(tempRoot), []); await fixture.source.stop();
  }
});

test('an aborted authenticated rehearsal removes its private files and never logs success', { skip: !nativeAvailable, timeout: 60000 }, async t => {
  const fixture = await sourceArchive(t, 'core'), tempRoot = await directory(t), events = [], controller = new AbortController();
  await assert.rejects(runRestoreCheck(fixture.env, { storage: inMemoryStorage(fixture.objects), tempRoot, signal: controller.signal,
    log: event => { events.push(event); if (event.phase === 'archive-restored') controller.abort(); } }));
  assert.ok(!events.some(event => event.phase === 'complete')); assert.deepEqual(await readdir(tempRoot), []); await fixture.source.stop();
});
