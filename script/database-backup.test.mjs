import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm, readdir, stat, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { createServer, Agent } from 'node:https';
import { Readable } from 'node:stream';
import { parseConfig, sealBackupFile, openBackupFile, createStorage, runBackup, runPostgres } from './database-backup.mjs';

const testKey = 'a1'.repeat(32);
function fixtureEnv(overrides = {}) {
  return { PATH: process.env.PATH, BACKUP_OPERATION: 'create-verified',
    DATABASE_URL: 'postgresql://backup_user:synthetic_password@127.0.0.1:5432/backup_runner_test',
    BACKUP_EXPECTED_DATABASE: 'backup_runner_test', BACKUP_EXPECTED_HOST: '127.0.0.1', BACKUP_SSLMODE: 'disable',
    BACKUP_ENCRYPTION_KEY: testKey, BACKUP_SCOPE: 'synthetic-test', BACKUP_OBJECT_PREFIX: 'database-backups/v1/',
    BACKUP_STORAGE_PRIVATE: 'confirmed', BACKUP_S3_ENDPOINT: 'https://127.0.0.1:443',
    BACKUP_S3_BUCKET: 'synthetic-backup-bucket', BACKUP_S3_REGION: 'us-east-1',
    BACKUP_S3_ACCESS_KEY_ID: 'synthetic-access-key', BACKUP_S3_SECRET_ACCESS_KEY: 'synthetic-storage-secret',
    BACKUP_MAX_BYTES: String(16 * 1024 * 1024), BACKUP_TIMEOUT_MS: '60000', ...overrides };
}
async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 'backup-runner-test-'));
  await chmod(path, 0o700);
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}
test('configuration pins the exact database and host and strips inherited PostgreSQL options', () => {
  const config = parseConfig(fixtureEnv({ PGHOSTADDR: '192.0.2.1', PGSERVICE: 'unexpected', PGOPTIONS: '-c role=superuser', AWS_SECRET_ACCESS_KEY: 'unrelated' }));
  assert.equal(config.pgEnvironment.PGHOST, '127.0.0.1');
  assert.equal(config.pgEnvironment.PGDATABASE, 'backup_runner_test');
  assert.equal(config.pgEnvironment.PGHOSTADDR, undefined);
  assert.equal(config.pgEnvironment.PGSERVICE, undefined);
  assert.equal(config.pgEnvironment.AWS_SECRET_ACCESS_KEY, undefined);
  assert.match(config.pgEnvironment.PGOPTIONS, /default_transaction_read_only=on/);
  for (const overrides of [
    { BACKUP_EXPECTED_DATABASE: 'another_test' }, { BACKUP_EXPECTED_HOST: 'localhost' },
    { DATABASE_URL: fixtureEnv().DATABASE_URL + '?host=elsewhere' },
    { DATABASE_URL: fixtureEnv().DATABASE_URL + '?sslmode=disable&sslmode=require' },
    { DATABASE_URL: fixtureEnv().DATABASE_URL + '?sslmode=require' },
    { BACKUP_SSLMODE: '' }, { BACKUP_ENCRYPTION_KEY: 'short' }, { BACKUP_OPERATION: '' },
    { BACKUP_S3_ENDPOINT: 'http://127.0.0.1' }, { BACKUP_S3_ENDPOINT: 'https://name:password@example.invalid' },
    { BACKUP_S3_URL_STYLE: 'unexpected' },
    { BACKUP_S3_URL_STYLE: 'virtual' },
    { BACKUP_S3_URL_STYLE: 'virtual', BACKUP_S3_ENDPOINT: 'https://storage.example.invalid', BACKUP_S3_BUCKET: 'synthetic.backup.bucket' },
    { BACKUP_OBJECT_PREFIX: 'archive/' }, { BACKUP_OBJECT_PREFIX: 'database-backups/../' },
    { BACKUP_STORAGE_PRIVATE: '' }, { BACKUP_MAX_BYTES: String(1024 ** 3) }, { BACKUP_MAX_BYTES: '-1' },
  ]) assert.throws(() => parseConfig(fixtureEnv(overrides)), undefined, JSON.stringify(Object.keys(overrides)));
});
test('invalid target fails before creating files or using storage', async t => {
  const path = await directory(t); let calls = 0;
  await assert.rejects(runBackup(fixtureEnv({ BACKUP_EXPECTED_DATABASE: 'wrong_test' }), {
    tempRoot: path, storage: { put() { calls++; }, get() { calls++; } },
  }), /DATABASE_TARGET_MISMATCH/);
  assert.equal(calls, 0); assert.deepEqual(await readdir(path), []);
});
test('AES-GCM roundtrip retains all bytes and creates private files', async t => {
  const path = await directory(t), data = randomBytes(100000), source = join(path, 'source.dump'), sealed = join(path, 'sealed.cvpg'), decoded = join(path, 'decoded.dump');
  await writeFile(source, data, { mode: 0o600 });
  const result = await sealBackupFile(source, sealed, testKey);
  assert.equal(result.encrypted.bytes, data.length + 36);
  assert.equal(result.plain.sha256, createHash('sha256').update(data).digest('hex'));
  const opened = await openBackupFile(sealed, decoded, testKey);
  assert.deepEqual(await readFile(decoded), data); assert.deepEqual(opened, result.plain);
  assert.equal((await stat(sealed)).mode & 0o777, 0o600);
  assert.equal((await stat(decoded)).mode & 0o777, 0o600);
});
test('tampering and the wrong key leave no unauthenticated output', async t => {
  const path = await directory(t), source = join(path, 'source.dump'), sealed = join(path, 'sealed.cvpg');
  await writeFile(source, randomBytes(4096), { mode: 0o600 }); await sealBackupFile(source, sealed, testKey);
  const bytes = await readFile(sealed), tampered = Buffer.from(bytes); tampered[30] ^= 1;
  const bad = join(path, 'bad.cvpg'); await writeFile(bad, tampered, { mode: 0o600 });
  for (const [input, key, name] of [[bad, testKey, 'tampered'], [sealed, 'b2'.repeat(32), 'wrong-key']]) {
    const output = join(path, name);
    await assert.rejects(openBackupFile(input, output, key), /BACKUP_AUTHENTICATION_FAILED/);
    await assert.rejects(stat(output), { code: 'ENOENT' });
  }
});
test('size bounds, invalid envelope and existing destinations cannot leak or delete files', async t => {
  const path = await directory(t), source = join(path, 'source.dump'), sealed = join(path, 'sealed.cvpg'), existing = join(path, 'existing');
  await writeFile(source, randomBytes(2048), { mode: 0o600 }); await writeFile(existing, 'preserve-me', { mode: 0o600 });
  await assert.rejects(sealBackupFile(source, sealed, testKey, 1024), /BACKUP_FILE_POLICY/);
  await assert.rejects(sealBackupFile(source, existing, testKey));
  assert.equal(await readFile(existing, 'utf8'), 'preserve-me');
  await sealBackupFile(source, sealed, testKey);
  await assert.rejects(openBackupFile(sealed, existing, testKey));
  assert.equal(await readFile(existing, 'utf8'), 'preserve-me');
  const bad = join(path, 'short'); await writeFile(bad, 'short');
  await assert.rejects(openBackupFile(bad, join(path, 'output'), testKey), /BACKUP_ENVELOPE_INVALID/);
});
test('CLI emits only a fixed diagnostic for credentials in malformed configuration', () => {
  const result = spawnSync(process.execPath, [new URL('./database-backup.mjs', import.meta.url).pathname, 'create'], {
    env: fixtureEnv({ DATABASE_URL: 'postgresql://super-secret-url-in-error', BACKUP_EXPECTED_DATABASE: 'different' }), encoding: 'utf8',
  });
  assert.equal(result.status, 1); assert.equal(result.stdout, '');
  assert.deepEqual(JSON.parse(result.stderr), { phase: 'failed', code: 'DATABASE_URL_INVALID' });
  assert.doesNotMatch(result.stderr, /super-secret|synthetic_password|synthetic-storage-secret|a1a1a1/);
});

async function storageFixture(t, { corrupt = false } = {}) {
  const path = await directory(t), certificate = join(path, 'cert.pem'), key = join(path, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', certificate,
    '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
  const objects = new Map(), requests = [];
  const server = createServer({ cert: await readFile(certificate), key: await readFile(key) }, async (request, response) => {
    const objectKey = decodeURIComponent(new URL(request.url, 'https://localhost').pathname);
    requests.push({ method: request.method, key: objectKey, conditional: request.headers['if-none-match'] });
    if (!request.headers.authorization?.startsWith('AWS4-HMAC-SHA256 ') || !request.headers.authorization.includes('Credential=synthetic-access-key/')) { response.writeHead(403); return response.end(); }
    if (request.method === 'PUT') {
      if (request.headers['if-none-match'] !== '*') { response.writeHead(400); return response.end(); }
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      if (objects.has(objectKey)) { response.writeHead(412, { 'Content-Type': 'application/xml' }); return response.end('<Error><Code>PreconditionFailed</Code></Error>'); }
      const body = Buffer.concat(chunks), etag = `"${createHash('sha256').update(body).digest('hex')}"`;
      objects.set(objectKey, { body, etag }); response.writeHead(200, { ETag: etag }); return response.end();
    }
    if (request.method === 'GET') {
      const object = objects.get(objectKey);
      if (!object) { response.writeHead(404); return response.end(); }
      if (request.headers['if-match'] && request.headers['if-match'] !== object.etag) { response.writeHead(412); return response.end(); }
      const body = Buffer.from(object.body);
      if (corrupt && objectKey.endsWith('.cvpg')) body[body.length - 1] ^= 1;
      response.writeHead(200, { ETag: object.etag, 'Content-Length': body.length, 'Content-Type': 'application/octet-stream' }); return response.end(body);
    }
    response.writeHead(405); response.end();
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const env = fixtureEnv({ BACKUP_S3_ENDPOINT: `https://127.0.0.1:${server.address().port}` });
  const agent = new Agent({ ca: await readFile(certificate), keepAlive: false });
  const storage = createStorage(parseConfig(env).storage, { requestHandler: { httpsAgent: agent } });
  t.after(async () => { storage.close(); agent.destroy(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return { env, storage, objects, requests };
}
test('real S3 SDK over local HTTPS enforces conditional writes without overwrite or delete', async t => {
  const fixture = await storageFixture(t), key = 'database-backups/v1/synthetic-test/immutable.cvpg', data = Buffer.from('synthetic encrypted fixture');
  const version = await fixture.storage.put(key, data, data.length, 'application/octet-stream');
  await assert.rejects(fixture.storage.put(key, Buffer.from('different'), 9, 'application/octet-stream'));
  const response = await fixture.storage.get(key, version); const chunks = [];
  for await (const chunk of response.body) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), data); assert.equal(fixture.objects.size, 1);
  assert.ok(fixture.requests.every(request => request.method === 'GET' || (request.method === 'PUT' && request.conditional === '*')));
});

const integrationUrl = process.env.BACKUP_TEST_DATABASE_URL;
test('actual signed S3 requests use provider-selected virtual-host or path addressing', async () => {
  const objectKey = 'database-backups/v1/synthetic-test/addressing.cvpg', observed = [];
  for (const style of ['path', 'virtual']) {
    const config = parseConfig(fixtureEnv({ BACKUP_S3_ENDPOINT: 'https://storage.example.invalid', BACKUP_S3_URL_STYLE: style }));
    const storage = createStorage(config.storage, { requestHandler: {
      async handle(request) {
        observed.push({ style, hostname: request.hostname, path: request.path, headers: request.headers });
        return { response: { statusCode: 200, headers: { etag: '"synthetic-etag"' }, body: Readable.from([]) } };
      }, destroy() {},
    } });
    try { await storage.put(objectKey, Buffer.from('synthetic'), 9, 'application/octet-stream'); }
    finally { storage.close(); }
  }
  assert.equal(observed.length, 2);
  assert.equal(observed[0].hostname, 'storage.example.invalid');
  assert.equal(observed[0].path, `/synthetic-backup-bucket/${objectKey}`);
  assert.equal(observed[1].hostname, 'synthetic-backup-bucket.storage.example.invalid');
  assert.equal(observed[1].path, `/${objectKey}`);
  for (const request of observed) {
    assert.equal(request.headers['if-none-match'], '*');
    assert.equal(request.headers.host, request.hostname);
    assert.match(request.headers.authorization, /^AWS4-HMAC-SHA256 /);
    assert.match(request.headers.authorization, /SignedHeaders=[^,]*host/);
  }
});
const requireIntegration = process.env.BACKUP_REQUIRE_INTEGRATION === 'true';
test('native PG18 dump, HTTPS upload/readback, decrypt and full restore preserve synthetic records', {
  skip: !integrationUrl && !requireIntegration,
}, async t => {
  assert.ok(integrationUrl, 'BACKUP_TEST_DATABASE_URL is mandatory for integration CI');
  const url = new URL(integrationUrl), sourceDatabase = decodeURIComponent(url.pathname.slice(1));
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname), 'Only disposable loopback database allowed');
  assert.match(sourceDatabase, /^[a-z][a-z0-9_]*_test$/);
  const fixture = await storageFixture(t), scratch = await directory(t);
  const env = { ...fixture.env, DATABASE_URL: integrationUrl, BACKUP_EXPECTED_DATABASE: sourceDatabase, BACKUP_EXPECTED_HOST: url.hostname,
    PG_DUMP_BIN: process.env.PG_DUMP_BIN || 'pg_dump', PG_RESTORE_BIN: process.env.PG_RESTORE_BIN || 'pg_restore', PSQL_BIN: process.env.PSQL_BIN || 'psql' };
  const config = parseConfig(env), writable = { ...config.pgEnvironment, PGOPTIONS: '-c statement_timeout=30000' };
  const query = async (sql, connection = writable) => (await runPostgres(config.binaries.psql, ['-X', '-w', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-c', sql], connection)).text.trim();
  await query("CREATE TABLE backup_runner_records (id bigserial PRIMARY KEY, label text NOT NULL, payload jsonb NOT NULL, binary_data bytea NOT NULL); INSERT INTO backup_runner_records(label,payload,binary_data) SELECT 'Synthetic Grüße ' || n, jsonb_build_object('number', n, 'nested', jsonb_build_array(true, null, '測試')), decode(md5(n::text),'hex') FROM generate_series(1,51) n; CREATE INDEX backup_runner_label ON backup_runner_records(label);");
  const digestSql = "SELECT count(*) || ':' || md5(string_agg(id::text || label || payload::text || encode(binary_data,'hex'), '|' ORDER BY id)) FROM backup_runner_records";
  const expected = await query(digestSql), logs = [];
  const manifest = await runBackup(env, { storage: fixture.storage, tempRoot: scratch, log: entry => logs.push(entry) });
  assert.equal(manifest.restoreTested, false); assert.equal(manifest.archiveDecoded, true);
  assert.equal(manifest.serverMajor, 18); assert.equal(fixture.objects.size, 2);
  assert.deepEqual(await readdir(scratch), []);
  const captured = JSON.stringify(logs);
  for (const secret of [url.password, sourceDatabase, env.BACKUP_S3_ENDPOINT, env.BACKUP_S3_SECRET_ACCESS_KEY, testKey]) assert.ok(!captured.includes(secret));
  const [archiveEntry] = [...fixture.objects.entries()].filter(([key]) => key.endsWith('.cvpg'));
  const sealed = join(scratch, 'readback.cvpg'), archive = join(scratch, 'restored.dump');
  await writeFile(sealed, archiveEntry[1].body, { mode: 0o600 }); await openBackupFile(sealed, archive, testKey);
  const restoredDatabase = `restored_${randomBytes(8).toString('hex')}_test`;
  await query(`CREATE DATABASE "${restoredDatabase}" TEMPLATE template0`);
  t.after(() => query(`DROP DATABASE "${restoredDatabase}" WITH (FORCE)`));
  await runPostgres(config.binaries.restore, ['--no-password', '--no-owner', '--no-privileges', '--single-transaction', '--dbname', restoredDatabase, archive], writable);
  assert.equal(await query(digestSql, { ...writable, PGDATABASE: restoredDatabase }), expected);
  assert.equal(await query("SELECT count(*) FROM pg_indexes WHERE indexname = 'backup_runner_label'", { ...writable, PGDATABASE: restoredDatabase }), '1');
  assert.equal(await query(digestSql), expected, 'Backup must not modify its source');

  const tampered = await storageFixture(t, { corrupt: true });
  await assert.rejects(runBackup({ ...env, BACKUP_S3_ENDPOINT: tampered.env.BACKUP_S3_ENDPOINT }, { storage: tampered.storage, tempRoot: scratch }), /BACKUP_READBACK_HASH_MISMATCH/);
  assert.equal(tampered.objects.size, 1, 'No success manifest after corrupt readback');
  assert.ok([...tampered.objects.keys()].every(key => key.endsWith('.cvpg')), 'Failed backups retain their immutable ciphertext for investigation');
  assert.deepEqual((await readdir(scratch)).sort(), ['readback.cvpg', 'restored.dump']);
  const bounded = await storageFixture(t);
  await assert.rejects(runBackup({ ...env, BACKUP_MAX_BYTES: '1024' }, { storage: bounded.storage, tempRoot: scratch }), /BACKUP_SIZE_EXCEEDED/);
  assert.equal(bounded.objects.size, 0, 'Oversized dumps never reach storage');
  await query('DROP TABLE backup_runner_records');
});
