/** One-shot, bounded PostgreSQL backup. No restore, deletion or retention task. */
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, lstat, mkdtemp, open, rm, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isIP } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { Transform, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

const require = createRequire(new URL('../config/db-backup-runtime/package.json', import.meta.url));
const MAGIC = Buffer.from('CVPGBAK2');
const AAD = Buffer.from('chatvice-postgresql-backup-v2');
const OVERHEAD = 36;
export const MAX_BACKUP_BYTES = 512 * 1024 * 1024;
export class BackupFailure extends Error {
  constructor(code) { super(code); this.name = 'BackupFailure'; this.code = code; }
}
const fail = code => { throw new BackupFailure(code); };
function boundedText(value, maximum = 512) {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum && !/[\x00-\x1f\x7f]/.test(value);
}
function backupKey(raw) {
  if (!/^[a-f0-9]{64}$/i.test(raw || '')) fail('BACKUP_KEY_REQUIRED');
  return Buffer.from(raw, 'hex');
}
export function parseConfig(env = process.env) {
  if (env.BACKUP_OPERATION !== 'create-verified') fail('BACKUP_OPERATION_REQUIRED');
  let databaseUrl;
  try { databaseUrl = new URL(env.DATABASE_URL); } catch { fail('DATABASE_URL_INVALID'); }
  if (!['postgres:', 'postgresql:'].includes(databaseUrl.protocol) || databaseUrl.hash) fail('DATABASE_URL_INVALID');
  const allowedQuery = new Set(['sslmode']);
  if ([...databaseUrl.searchParams.keys()].some(key => !allowedQuery.has(key)) || databaseUrl.searchParams.getAll('sslmode').length > 1) fail('DATABASE_OPTIONS_REFUSED');
  let database, user, password;
  try {
    database = decodeURIComponent(databaseUrl.pathname.slice(1));
    user = decodeURIComponent(databaseUrl.username); password = decodeURIComponent(databaseUrl.password);
  } catch { fail('DATABASE_URL_INVALID'); }
  if (!boundedText(database, 63) || /[\/\\]/.test(database) || !boundedText(user, 63) || !boundedText(password, 4096)) fail('DATABASE_URL_INVALID');
  const host = databaseUrl.hostname.replace(/^\[|\]$/g, '');
  if (!boundedText(host, 253) || /[,\/\\]/.test(host) || host !== env.BACKUP_EXPECTED_HOST || database !== env.BACKUP_EXPECTED_DATABASE) fail('DATABASE_TARGET_MISMATCH');
  const sslmode = env.BACKUP_SSLMODE || databaseUrl.searchParams.get('sslmode');
  if (!['disable', 'require', 'verify-ca', 'verify-full'].includes(sslmode)) fail('DATABASE_SSLMODE_REQUIRED');
  if (env.BACKUP_SSLMODE && databaseUrl.searchParams.has('sslmode') && env.BACKUP_SSLMODE !== databaseUrl.searchParams.get('sslmode')) fail('DATABASE_SSLMODE_CONFLICT');
  const key = backupKey(env.BACKUP_ENCRYPTION_KEY); key.fill(0);
  const scope = env.BACKUP_SCOPE;
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(scope || '')) fail('BACKUP_SCOPE_INVALID');
  const prefix = env.BACKUP_OBJECT_PREFIX;
  if (!/^database-backups\/(?:[a-z0-9][a-z0-9_-]{0,63}\/){1,4}$/.test(prefix || '')) fail('BACKUP_PREFIX_INVALID');
  if (env.BACKUP_STORAGE_PRIVATE !== 'confirmed') fail('PRIVATE_STORAGE_CONFIRMATION_REQUIRED');
  let endpoint;
  try { endpoint = new URL(env.BACKUP_S3_ENDPOINT); } catch { fail('STORAGE_ENDPOINT_INVALID'); }
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/') fail('STORAGE_ENDPOINT_INVALID');
  const urlStyle = env.BACKUP_S3_URL_STYLE || 'path';
  if (!['path', 'virtual'].includes(urlStyle)) fail('STORAGE_URL_STYLE_INVALID');
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(env.BACKUP_S3_BUCKET || '')) fail('STORAGE_BUCKET_INVALID');
  // The SDK silently falls back to path addressing for dotted HTTPS buckets or IP endpoints.
  if (urlStyle === 'virtual' && (env.BACKUP_S3_BUCKET.includes('.') || isIP(endpoint.hostname.replace(/^\[|\]$/g, '')))) fail('STORAGE_VIRTUAL_ADDRESS_INVALID');
  if (!boundedText(env.BACKUP_S3_ACCESS_KEY_ID, 256) || !boundedText(env.BACKUP_S3_SECRET_ACCESS_KEY, 4096)) fail('STORAGE_CREDENTIALS_REQUIRED');
  if (env.BACKUP_S3_SESSION_TOKEN !== undefined && !boundedText(env.BACKUP_S3_SESSION_TOKEN, 8192)) fail('STORAGE_CREDENTIALS_INVALID');
  const maxBytes = Number(env.BACKUP_MAX_BYTES || MAX_BACKUP_BYTES);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > MAX_BACKUP_BYTES) fail('BACKUP_SIZE_LIMIT_INVALID');
  const timeoutMs = Number(env.BACKUP_TIMEOUT_MS || 900000);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 1800000) fail('BACKUP_TIMEOUT_INVALID');
  const pgEnvironment = {
    PATH: env.PATH || process.env.PATH, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8',
    PGHOST: host, PGPORT: databaseUrl.port || '5432', PGDATABASE: database,
    PGUSER: user, PGPASSWORD: password, PGSSLMODE: sslmode, PGCONNECT_TIMEOUT: '15',
    PGAPPNAME: 'chatvice-database-backup', PGOPTIONS: '-c default_transaction_read_only=on -c statement_timeout=600000',
  };
  if (env.BACKUP_SSL_ROOT_CERT) {
    if (!boundedText(env.BACKUP_SSL_ROOT_CERT, 4096) || !env.BACKUP_SSL_ROOT_CERT.startsWith('/')) fail('DATABASE_CA_PATH_INVALID');
    pgEnvironment.PGSSLROOTCERT = env.BACKUP_SSL_ROOT_CERT;
  }
  return {
    database, host, scope, prefix, maxBytes, timeoutMs, pgEnvironment,
    encryptionKey: env.BACKUP_ENCRYPTION_KEY,
    binaries: { dump: env.PG_DUMP_BIN || 'pg_dump', restore: env.PG_RESTORE_BIN || 'pg_restore', psql: env.PSQL_BIN || 'psql' },
    storage: { endpoint: endpoint.href, region: env.BACKUP_S3_REGION || 'auto', bucket: env.BACKUP_S3_BUCKET, urlStyle,
      credentials: { accessKeyId: env.BACKUP_S3_ACCESS_KEY_ID, secretAccessKey: env.BACKUP_S3_SECRET_ACCESS_KEY,
        ...(env.BACKUP_S3_SESSION_TOKEN ? { sessionToken: env.BACKUP_S3_SESSION_TOKEN } : {}) } },
  };
}

class ByteLimit extends Transform {
  constructor(maxBytes) { super(); this.maxBytes = maxBytes; this.bytes = 0; this.hash = createHash('sha256'); }
  _transform(chunk, encoding, done) {
    this.bytes += chunk.length;
    if (this.bytes > this.maxBytes) return done(new BackupFailure('BACKUP_SIZE_EXCEEDED'));
    this.hash.update(chunk); done(null, chunk);
  }
  result() { return { bytes: this.bytes, sha256: this.hash.digest('hex') }; }
}
async function privateOutput(path) {
  const parent = await lstat(dirname(resolve(path)));
  if (!parent.isDirectory() || parent.isSymbolicLink() || (parent.mode & 0o077) || (process.getuid && parent.uid !== process.getuid())) fail('PRIVATE_DIRECTORY_REQUIRED');
}
async function regularInput(path, maxBytes) {
  const entry = await lstat(path);
  if (!entry.isFile() || entry.isSymbolicLink() || entry.size <= 0 || entry.size > maxBytes) fail('BACKUP_FILE_POLICY');
  return entry.size;
}
export async function sealBackupFile(source, destination, rawKey, maxBytes = MAX_BACKUP_BYTES, signal) {
  await privateOutput(destination);
  await regularInput(source, maxBytes);
  const key = backupKey(rawKey), iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(AAD);
  const inputHash = createHash('sha256'); let inputBytes = 0;
  const output = new ByteLimit(maxBytes + OVERHEAD);
  let created = false, handle;
  async function* encrypted() {
    yield Buffer.concat([MAGIC, iv]);
    const stream = createReadStream(source);
    try {
      for await (const part of stream) {
        inputBytes += part.length;
        if (inputBytes > maxBytes) fail('BACKUP_SIZE_EXCEEDED');
        inputHash.update(part); yield cipher.update(part);
      }
      yield cipher.final(); yield cipher.getAuthTag();
    }
    finally { stream.destroy(); }
  }
  try {
    handle = await open(destination, 'wx', 0o600); created = true;
    await pipeline(Readable.from(encrypted()), output, handle.createWriteStream(), { signal });
    return { plain: { bytes: inputBytes, sha256: inputHash.digest('hex') }, encrypted: output.result() };
  } catch (error) { if (created) await rm(destination, { force: true }); throw error; }
  finally { key.fill(0); await handle?.close(); }
}
export async function openBackupFile(source, destination, rawKey, maxBytes = MAX_BACKUP_BYTES, signal) {
  await privateOutput(destination);
  const size = await regularInput(source, maxBytes + OVERHEAD);
  if (size <= OVERHEAD) fail('BACKUP_ENVELOPE_INVALID');
  const handle = await open(source, 'r'), header = Buffer.alloc(20), tag = Buffer.alloc(16);
  try { await handle.read(header, 0, 20, 0); await handle.read(tag, 0, 16, size - 16); } finally { await handle.close(); }
  if (!header.subarray(0, 8).equals(MAGIC)) fail('BACKUP_ENVELOPE_INVALID');
  const key = backupKey(rawKey), decipher = createDecipheriv('aes-256-gcm', key, header.subarray(8));
  decipher.setAAD(AAD); decipher.setAuthTag(tag);
  const limit = new ByteLimit(maxBytes);
  let created = false, output;
  try {
    output = await open(destination, 'wx', 0o600); created = true;
    // The output stays private and is never passed to PostgreSQL until final authentication succeeds.
    await pipeline(createReadStream(source, { start: 20, end: size - 17 }), decipher, limit,
      output.createWriteStream(), { signal });
    return limit.result();
  } catch { if (created) await rm(destination, { force: true }); fail('BACKUP_AUTHENTICATION_FAILED'); }
  finally { key.fill(0); await output?.close(); }
}

export async function runPostgres(binary, args, environment, { output, maxBytes = 16 * 1024 * 1024, signal } = {}) {
  if (output) await privateOutput(output);
  const outputHandle = output ? await open(output, 'wx', 0o600) : null;
  const child = spawn(binary, args, { env: environment, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
  // PostgreSQL stderr can contain database names, queries or credentials. Never forward it.
  child.stderr.resume();
  const abort = () => child.kill('SIGKILL');
  if (signal?.aborted) abort();
  signal?.addEventListener('abort', abort, { once: true });
  const completed = new Promise((resolve, reject) => {
    child.once('error', () => reject(new BackupFailure('POSTGRES_PROCESS_FAILED')));
    child.once('close', (code, sig) => code === 0 && !sig ? resolve() : reject(new BackupFailure('POSTGRES_PROCESS_FAILED')));
  });
  // Attach immediately so a spawn error cannot become an unhandled rejection while streaming.
  completed.catch(() => {});
  const limiter = new ByteLimit(maxBytes), chunks = [];
  const sink = outputHandle ? outputHandle.createWriteStream() : new Transform({ transform(chunk, encoding, done) { chunks.push(chunk); done(); } });
  try {
    await pipeline(child.stdout, limiter, sink, { signal });
    await completed;
    return { ...limiter.result(), text: output ? undefined : Buffer.concat(chunks).toString('utf8') };
  } catch (error) { abort(); await completed.catch(() => {}); if (output) await rm(output, { force: true }); throw error; }
  finally { signal?.removeEventListener('abort', abort); await outputHandle?.close(); }
}

export function createStorage(config, options = {}) {
  const { S3Client, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
  const client = new S3Client({ endpoint: config.endpoint, region: config.region, credentials: config.credentials,
    forcePathStyle: config.urlStyle !== 'virtual', maxAttempts: 1, requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED', ...options });
  return {
    async put(key, body, size, type, signal) {
      const result = await client.send(new PutObjectCommand({ Bucket: config.bucket, Key: key, Body: body,
        ContentLength: size, ContentType: type, CacheControl: 'no-store', IfNoneMatch: '*' }), { abortSignal: signal });
      return { etag: result.ETag, versionId: result.VersionId };
    },
    async get(key, version, signal) {
      const result = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key,
        ...(version.versionId ? { VersionId: version.versionId } : {}), ...(version.etag ? { IfMatch: version.etag } : {}) }), { abortSignal: signal });
      if (!result.Body || !Number.isSafeInteger(result.ContentLength)) fail('STORAGE_RESPONSE_INVALID');
      return { body: result.Body, length: result.ContentLength };
    },
    close() { client.destroy(); },
  };
}
async function download(storage, key, version, destination, expected, maxBytes, signal) {
  const response = await storage.get(key, version, signal);
  if (response.length !== expected.bytes || response.length > maxBytes) { response.body.destroy?.(); fail('BACKUP_READBACK_SIZE_MISMATCH'); }
  const limit = new ByteLimit(maxBytes);
  await pipeline(response.body, limit, createWriteStream(destination, { flags: 'wx', mode: 0o600 }), { signal });
  const result = limit.result();
  if (result.bytes !== expected.bytes || result.sha256 !== expected.sha256) fail('BACKUP_READBACK_HASH_MISMATCH');
}
export async function runBackup(env = process.env, { storage, tempRoot = tmpdir(), signal, log = () => {} } = {}) {
  const config = parseConfig(env);
  const timeout = AbortSignal.timeout(config.timeoutMs);
  signal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const directory = await mkdtemp(join(tempRoot, 'chatvice-db-backup-'));
  await chmod(directory, 0o700);
  let ownStorage = false;
  try {
    const disk = await statfs(directory);
    if (disk.bavail * disk.bsize < 2 * (config.maxBytes + OVERHEAD) + 16 * 1024 * 1024) fail('BACKUP_TEMP_SPACE_INSUFFICIENT');
    for (const binary of Object.values(config.binaries)) {
      const { text } = await runPostgres(binary, ['--version'], config.pgEnvironment, { maxBytes: 4096, signal });
      if (!/\(PostgreSQL\) 18\./.test(text)) fail('POSTGRES_CLIENT_18_REQUIRED');
    }
    const identity = await runPostgres(config.binaries.psql, ['--no-psqlrc', '--no-password', '--tuples-only', '--no-align', '--set=ON_ERROR_STOP=1', '--command',
      "SELECT json_build_object('database', current_database(), 'version', current_setting('server_version_num')::integer, 'readOnly', current_setting('default_transaction_read_only'))"],
      config.pgEnvironment, { maxBytes: 4096, signal });
    let source;
    try { source = JSON.parse(identity.text); } catch { fail('DATABASE_IDENTITY_INVALID'); }
    if (source.database !== config.database || source.readOnly !== 'on') fail('DATABASE_TARGET_MISMATCH');
    const serverMajor = Math.floor(source.version / 10000);
    if (!Number.isSafeInteger(source.version) || serverMajor < 12 || serverMajor > 18) fail('POSTGRES_SERVER_VERSION_REFUSED');
    log({ phase: 'target-verified' });
    const archive = join(directory, 'database.dump'), sealed = join(directory, 'database.cvpg'), readback = join(directory, 'readback.cvpg'), verified = join(directory, 'verified.dump');
    await runPostgres(config.binaries.dump, ['--no-password', '--format=custom', '--compress=gzip:6', '--lock-wait-timeout=15000', '--quote-all-identifiers'],
      config.pgEnvironment, { output: archive, maxBytes: config.maxBytes, signal });
    const integrity = await sealBackupFile(archive, sealed, config.encryptionKey, config.maxBytes, signal);
    await rm(archive);
    log({ phase: 'archive-encrypted' });
    const backupId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`;
    const key = `${config.prefix}${config.scope}/${backupId}.cvpg`;
    if (!storage) { storage = createStorage(config.storage); ownStorage = true; }
    let body = createReadStream(sealed), version;
    try { version = await storage.put(key, body, integrity.encrypted.bytes, 'application/octet-stream', signal); } finally { body.destroy(); }
    await download(storage, key, version, readback, integrity.encrypted, config.maxBytes + OVERHEAD, signal);
    await rm(sealed);
    const restored = await openBackupFile(readback, verified, config.encryptionKey, config.maxBytes, signal);
    if (restored.bytes !== integrity.plain.bytes || restored.sha256 !== integrity.plain.sha256) fail('BACKUP_PLAINTEXT_HASH_MISMATCH');
    const catalog = await runPostgres(config.binaries.restore, ['--list', verified], config.pgEnvironment, { signal });
    if (!/Format: CUSTOM/.test(catalog.text) || !/TOC Entries: \d+/.test(catalog.text)) fail('BACKUP_CATALOG_INVALID');
    // Decode all archive data without a connection or output file; a TOC listing alone does not read table blocks.
    await runPostgres(config.binaries.restore, ['--no-owner', '--no-privileges', '--file=/dev/null', verified], config.pgEnvironment, { signal });
    const manifest = {
      version: 2, backupId, scope: config.scope, createdAt: new Date().toISOString(), format: 'postgresql-custom',
      encryption: 'AES-256-GCM', clientMajor: 18, serverMajor,
      archive: integrity.plain, encrypted: integrity.encrypted,
      readbackVerified: true, authenticationVerified: true, archiveDecoded: true, restoreTested: false,
    };
    const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
    const manifestVersion = await storage.put(`${key}.json`, bytes, bytes.length, 'application/json', signal);
    await download(storage, `${key}.json`, manifestVersion, join(directory, 'manifest-readback.json'),
      { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }, 16384, signal);
    log({ phase: 'complete', ...manifest });
    return manifest;
  } finally {
    if (ownStorage) storage?.close();
    await rm(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once('SIGINT', abort); process.once('SIGTERM', abort);
  try {
    if (process.argv.length !== 3 || process.argv[2] !== 'create') fail('USE_CREATE_COMMAND');
    await runBackup(process.env, { signal: controller.signal, log: event => console.log(JSON.stringify(event)) });
  } catch (error) {
    console.error(JSON.stringify({ phase: 'failed', code: error instanceof BackupFailure ? error.code : 'BACKUP_OPERATION_FAILED' }));
    process.exitCode = 1;
  } finally { process.removeListener('SIGINT', abort); process.removeListener('SIGTERM', abort); }
}
