/** One-shot recovery rehearsal. Object storage is read-only; PostgreSQL is disposable and socket-only. */
import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { BackupFailure, MAX_BACKUP_BYTES, createStorage, openBackupFile, runPostgres } from './database-backup.mjs';

const fail = code => { throw new BackupFailure(code); };
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const hashPattern = /^[a-f0-9]{64}$/;
const fixedPath = '/usr/lib/postgresql/18/bin:/usr/local/bin:/usr/bin:/bin';
const objectIdPattern = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const bounded = (value, max = 512) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
const identifier = name => `"${name.replaceAll('"', '""')}"`;
const qualified = table => `${identifier(table.schema)}.${identifier(table.name)}`;

// These are pre-migration read paths. New auth/payment-v2 tables are intentionally not prerequisites.
export const RESTORE_PROFILES = Object.freeze({
  core: {
    merchants: ['id', 'email', 'password'], customers: ['id', 'phone_number', 'email', 'pin_code'],
    session: ['sid', 'sess', 'expire'], payment_transactions: ['id', 'merchant_id', 'gateway_id', 'amount', 'status'],
    payment_gateways: ['id', 'is_active', 'environment'], coin_orders: ['id', 'order_id', 'merchant_id', 'amount', 'status'],
  },
  mail: {
    merchants: ['id'], mail_schema_migrations: ['name', 'sha256', 'initial_tenant', 'applied_at'],
    mail_domains: ['id', 'tenant_id', 'domain', 'status'],
    mail_mailboxes: ['id', 'tenant_id', 'domain_id', 'local_part', 'enabled'],
    mail_memberships: ['id', 'tenant_id', 'mailbox_id', 'user_id', 'role'],
    mail_threads: ['id', 'tenant_id', 'mailbox_id', 'subject'],
    mail_messages: ['id', 'tenant_id', 'mailbox_id', 'thread_id', 'direction', 'folder', 'status'],
    mail_attachments: ['id', 'tenant_id', 'message_id', 'object_key', 'size_bytes'],
    mail_delivery_events: ['id', 'tenant_id', 'message_id', 'provider_event_id', 'event_type'],
    mail_aliases: ['id', 'tenant_id', 'domain_id', 'mailbox_id', 'local_part'],
  },
});

// Immutable pre-auth Mail history from the reviewed eight-migration release.
export const MAIL_PRE_AUTH_MIGRATIONS = Object.freeze({
  '20261026_chatvice_mail_v1.sql': '663e18cdab839da45b98503c682dd6be5e4439e319fe65ce493086ef85557b91',
  '20261026_chatvice_mail_attachments_v2.sql': 'f981777a7ad9ab3d2da6f120c146e1e50110153a7c7a8dfdd33dc425dedb89cb',
  '20261027_chatvice_mail_login.sql': '95600ce5ae209aa918cbf217732eda36e4d00389310f88e2a15b2d2697e9a062',
  '20261027_chatvice_mail_delivery_recipients_v3.sql': '17002917795132e86671e4dd90326c7ac9f39b7dc8c5f2479983091fb028f886',
  '20261101_chatvice_mail_reminders_v4.sql': '406802fa50359137c15a0f3ee68c239a9446816bec135a8517393b619f32a641',
  '20261105_chatvice_mail_onboarding_v5.sql': 'f4f2eb9a152c4337bdd3646e517d9635a0f1032ddb34c017a02174f6020ed425',
  '20261112_chatvice_mail_public_signup_v6.sql': '71ae8bb4b802b956d54ec9696ab5b99da586b0d0edcc2a512787021a40f7319c',
  '20261113_chatvice_mail_unlimited_public_v7.sql': '2048cb6bebc61070464f5468e30c4e8bf25fac83dbc9d50b2ed0b0e82608d775',
});
export const MAIL_PRE_AUTH_TABLES = Object.freeze([
  'merchants', 'supervisors', 'leads', 'mail_schema_migrations', 'mail_domains', 'mail_mailboxes',
  'mail_memberships', 'mail_aliases', 'mail_threads', 'mail_messages', 'mail_attachments', 'mail_delivery_events',
  'mail_login_users', 'mail_login_sessions', 'mail_login_limits', 'mail_reminders', 'mail_mailbox_provisioning',
  'mail_account_invitations', 'mail_public_signups', 'mail_public_send_limits',
]);

export function parseRestoreConfig(env = process.env) {
  if (env.BACKUP_OPERATION !== 'restore-isolated') fail('RESTORE_OPERATION_REQUIRED');
  for (const key of ['RESTORE_DATABASE_URL', 'BACKUP_RESTORE_DATABASE_URL', 'BACKUP_RESTORE_HOST', 'BACKUP_RESTORE_DATABASE', 'BACKUP_RESTORE_LATEST']) {
    if (env[key] !== undefined) fail('EXTERNAL_OR_AMBIGUOUS_RESTORE_TARGET_REFUSED');
  }
  if (!objectIdPattern.test(env.BACKUP_RESTORE_ID || '')) fail('EXACT_BACKUP_ID_REQUIRED');
  if (!Object.hasOwn(RESTORE_PROFILES, env.BACKUP_RESTORE_PROFILE || '')) fail('RESTORE_PROFILE_REQUIRED');
  for (const key of ['BACKUP_RESTORE_MANIFEST_SHA256', 'BACKUP_RESTORE_ENCRYPTED_SHA256', 'BACKUP_RESTORE_PLAINTEXT_SHA256']) {
    if (!hashPattern.test(env[key] || '')) fail('INDEPENDENT_BACKUP_HASHES_REQUIRED');
  }
  if (!/^[a-f0-9]{64}$/i.test(env.BACKUP_ENCRYPTION_KEY || '')) fail('BACKUP_KEY_REQUIRED');
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(env.BACKUP_SCOPE || '')) fail('BACKUP_SCOPE_INVALID');
  if (!/^database-backups\/(?:[a-z0-9][a-z0-9_-]{0,63}\/){1,4}$/.test(env.BACKUP_OBJECT_PREFIX || '')) fail('BACKUP_PREFIX_INVALID');
  if (env.BACKUP_STORAGE_PRIVATE !== 'confirmed') fail('PRIVATE_STORAGE_CONFIRMATION_REQUIRED');
  let endpoint;
  try { endpoint = new URL(env.BACKUP_S3_ENDPOINT); } catch { fail('STORAGE_ENDPOINT_INVALID'); }
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/') fail('STORAGE_ENDPOINT_INVALID');
  const urlStyle = env.BACKUP_S3_URL_STYLE || 'path';
  if (!['path', 'virtual'].includes(urlStyle)) fail('STORAGE_URL_STYLE_INVALID');
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(env.BACKUP_S3_BUCKET || '')) fail('STORAGE_BUCKET_INVALID');
  if (urlStyle === 'virtual' && (env.BACKUP_S3_BUCKET.includes('.') || isIP(endpoint.hostname.replace(/^\[|\]$/g, '')))) fail('STORAGE_VIRTUAL_ADDRESS_INVALID');
  if (!bounded(env.BACKUP_S3_ACCESS_KEY_ID, 256) || !bounded(env.BACKUP_S3_SECRET_ACCESS_KEY, 4096)) fail('STORAGE_CREDENTIALS_REQUIRED');
  if (env.BACKUP_S3_SESSION_TOKEN !== undefined && !bounded(env.BACKUP_S3_SESSION_TOKEN, 8192)) fail('STORAGE_CREDENTIALS_INVALID');
  if (!bounded(env.BACKUP_S3_REGION || 'auto', 128)) fail('STORAGE_REGION_INVALID');
  const maxBytes = Number(env.BACKUP_MAX_BYTES || MAX_BACKUP_BYTES);
  const timeoutMs = Number(env.BACKUP_TIMEOUT_MS || 900000);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > MAX_BACKUP_BYTES) fail('BACKUP_SIZE_LIMIT_INVALID');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 1800000) fail('BACKUP_TIMEOUT_INVALID');
  const binaries = { initdb: env.PG_INITDB_BIN || 'initdb', server: env.PG_SERVER_BIN || 'postgres', restore: env.PG_RESTORE_BIN || 'pg_restore', psql: env.PSQL_BIN || 'psql' };
  for (const binary of Object.values(binaries)) if (!bounded(binary, 4096)) fail('POSTGRES_BINARY_INVALID');
  return {
    backupId: env.BACKUP_RESTORE_ID, profile: env.BACKUP_RESTORE_PROFILE, scope: env.BACKUP_SCOPE, prefix: env.BACKUP_OBJECT_PREFIX,
    manifestHash: env.BACKUP_RESTORE_MANIFEST_SHA256, encryptedHash: env.BACKUP_RESTORE_ENCRYPTED_SHA256,
    plaintextHash: env.BACKUP_RESTORE_PLAINTEXT_SHA256, encryptionKey: env.BACKUP_ENCRYPTION_KEY, maxBytes, timeoutMs, binaries,
    storage: { endpoint: endpoint.href, region: env.BACKUP_S3_REGION || 'auto', bucket: env.BACKUP_S3_BUCKET, urlStyle,
      credentials: { accessKeyId: env.BACKUP_S3_ACCESS_KEY_ID, secretAccessKey: env.BACKUP_S3_SECRET_ACCESS_KEY,
        ...(env.BACKUP_S3_SESSION_TOKEN ? { sessionToken: env.BACKUP_S3_SESSION_TOKEN } : {}) } },
  };
}

export function isolatedEnvironment(directory, database = 'postgres', user = 'restore_admin') {
  return {
    PATH: fixedPath, HOME: directory, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8',
    PGHOST: join(directory, 'socket'), PGPORT: '5432', PGDATABASE: database, PGUSER: user,
    PGSSLMODE: 'disable', PGCONNECT_TIMEOUT: '2', PGAPPNAME: 'chatvice-isolated-recovery-check',
    PGOPTIONS: '-c statement_timeout=600000 -c lock_timeout=15000 -c row_security=off',
    PSQLRC: '/dev/null', PGPASSFILE: '/dev/null', PGSERVICEFILE: '/dev/null', PGSYSCONFDIR: directory,
  };
}

async function download(storage, key, destination, maximum, expectedHash, expectedBytes, signal) {
  const response = await storage.get(key, {}, signal);
  if (!Number.isSafeInteger(response.length) || response.length <= 0 || response.length > maximum || (expectedBytes !== undefined && response.length !== expectedBytes)) {
    response.body?.destroy?.(); fail('RESTORE_OBJECT_SIZE_MISMATCH');
  }
  let bytes = 0; const hash = createHash('sha256');
  const limiter = new Transform({ transform(chunk, encoding, done) {
    bytes += chunk.length;
    if (bytes > maximum || bytes > response.length) return done(new BackupFailure('RESTORE_OBJECT_SIZE_MISMATCH'));
    hash.update(chunk); done(null, chunk);
  } });
  await pipeline(response.body, limiter, createWriteStream(destination, { flags: 'wx', mode: 0o600 }), { signal });
  if (bytes !== response.length || hash.digest('hex') !== expectedHash) fail('RESTORE_OBJECT_HASH_MISMATCH');
}

function verifyManifest(manifest, config) {
  if (!manifest || manifest.version !== 2 || manifest.backupId !== config.backupId || manifest.scope !== config.scope ||
      manifest.format !== 'postgresql-custom' || manifest.encryption !== 'AES-256-GCM' || manifest.clientMajor !== 18 ||
      !Number.isSafeInteger(manifest.serverMajor) || manifest.serverMajor < 12 || manifest.serverMajor > 18 ||
      manifest.readbackVerified !== true || manifest.authenticationVerified !== true || manifest.archiveDecoded !== true || manifest.restoreTested !== false ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(manifest.createdAt || '') || !Number.isFinite(Date.parse(manifest.createdAt))) fail('RESTORE_MANIFEST_INVALID');
  if (!manifest.archive || !Number.isSafeInteger(manifest.archive.bytes) || manifest.archive.bytes <= 0 || manifest.archive.bytes > config.maxBytes ||
      manifest.archive.sha256 !== config.plaintextHash || !manifest.encrypted ||
      manifest.encrypted.bytes !== manifest.archive.bytes + 36 || manifest.encrypted.sha256 !== config.encryptedHash) fail('RESTORE_MANIFEST_INTEGRITY_MISMATCH');
}

export function inspectArchiveCatalog(text) {
  if (!/Format: CUSTOM/.test(text) || !/TOC Entries: \d+/.test(text)) fail('RESTORE_ARCHIVE_CATALOG_INVALID');
  const objects = { tables: 0, tableData: 0, indexes: 0, constraints: 0, foreignKeys: 0 };
  for (const line of text.split('\n')) {
    const entry = line.match(/^\d+; \d+ \d+ (.+)$/)?.[1];
    if (!entry) continue;
    if (/^(?:SUBSCRIPTION|FOREIGN DATA WRAPPER|FOREIGN TABLE|SERVER|USER MAPPING)\b/.test(entry)) fail('RESTORE_NETWORK_OBJECT_REFUSED');
    if (/^EXTENSION\b/.test(entry) && !/^EXTENSION - plpgsql(?:\s|$)/.test(entry)) fail('RESTORE_ARCHIVE_EXTENSION_REFUSED');
    if (/^TABLE DATA /.test(entry)) objects.tableData++;
    else if (/^TABLE (?!ATTACH )/.test(entry)) objects.tables++;
    else if (/^INDEX (?!ATTACH )/.test(entry)) objects.indexes++;
    else if (/^FK CONSTRAINT /.test(entry)) objects.foreignKeys++;
    else if (/^(?:CHECK )?CONSTRAINT /.test(entry)) objects.constraints++;
  }
  if (objects.tables === 0) fail('RESTORE_ARCHIVE_EMPTY');
  return objects;
}

const psqlArgs = ['--no-psqlrc', '--no-password', '--tuples-only', '--no-align', '--quiet', '--set=ON_ERROR_STOP=1'];
async function sql(config, env, query, signal, maxBytes = 4 * 1024 * 1024) {
  return (await runPostgres(config.binaries.psql, [...psqlArgs, '--command', query], env, { signal, maxBytes })).text.trim();
}

async function startServer(config, directory, signal) {
  const env = isolatedEnvironment(directory);
  const args = ['-D', join(directory, 'data'), '-c', 'listen_addresses=', '-c', `unix_socket_directories=${env.PGHOST}`,
    '-c', 'unix_socket_permissions=0700', '-c', 'port=5432', '-c', 'ssl=off', '-c', 'max_connections=12',
    '-c', 'shared_buffers=32MB', '-c', 'work_mem=4MB', '-c', 'maintenance_work_mem=32MB', '-c', 'temp_file_limit=262144',
    '-c', 'max_worker_processes=0', '-c', 'max_logical_replication_workers=0', '-c', 'max_parallel_workers=0',
    '-c', 'max_wal_senders=0', '-c', 'autovacuum=off', '-c', 'logging_collector=off', '-c', 'log_statement=none'];
  const child = spawn(config.binaries.server, args, { env, stdio: ['ignore', 'ignore', 'ignore'], detached: true, shell: false });
  let finished = false;
  const closed = new Promise(resolve => {
    child.once('error', () => { finished = true; resolve(); });
    child.once('close', () => { finished = true; resolve(); });
  });
  const stop = async () => {
    if (finished) return;
    child.kill('SIGINT');
    await Promise.race([closed, delay(10000, undefined, { ref: false })]);
    if (!finished) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') fail('RESTORE_CLUSTER_CLEANUP_FAILED'); }
      await Promise.race([closed, delay(5000, undefined, { ref: false })]);
    }
    if (!finished) fail('RESTORE_CLUSTER_CLEANUP_FAILED');
  };
  try {
    for (let attempt = 0; attempt < 120; attempt++) {
      signal.throwIfAborted();
      if (finished) fail('RESTORE_CLUSTER_START_FAILED');
      try { if (await sql(config, env, 'SELECT 1', signal, 1024) === '1') return { stop }; } catch (error) { if (signal.aborted) throw error; }
      await delay(100, undefined, { signal });
    }
    fail('RESTORE_CLUSTER_START_TIMEOUT');
  } catch (error) { await stop(); throw error; }
}

const catalogQuery = `WITH user_tables AS (
 SELECT c.oid,n.nspname,c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE c.relkind IN ('r','p') AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
)
SELECT json_build_object(
 'tables',(SELECT coalesce(json_agg(json_build_object('schema',t.nspname,'name',t.relname,
   'columns',(SELECT json_agg(a.attname ORDER BY a.attnum) FROM pg_attribute a WHERE a.attrelid=t.oid AND a.attnum>0 AND NOT a.attisdropped),
   'primaryKeys',(SELECT count(*) FROM pg_constraint k WHERE k.conrelid=t.oid AND k.contype='p')) ORDER BY t.nspname,t.relname),'[]'::json) FROM user_tables t),
 'indexes',(SELECT count(*) FROM pg_index i JOIN user_tables t ON t.oid=i.indrelid),
 'invalidIndexes',(SELECT count(*) FROM pg_index i JOIN user_tables t ON t.oid=i.indrelid WHERE NOT i.indisvalid OR NOT i.indisready),
 'constraints',(SELECT json_build_object('primaryKeys',count(*) FILTER(WHERE k.contype='p'),'unique',count(*) FILTER(WHERE k.contype='u'),
   'foreignKeys',count(*) FILTER(WHERE k.contype='f'),'topLevelForeignKeys',count(*) FILTER(WHERE k.contype='f' AND k.conparentid=0),
   'checks',count(*) FILTER(WHERE k.contype='c'),'exclusions',count(*) FILTER(WHERE k.contype='x'),
   'unvalidated',count(*) FILTER(WHERE NOT k.convalidated)) FROM pg_constraint k JOIN user_tables t ON t.oid=k.conrelid))`;

async function verifyRestoredDatabase(config, directory, database, archiveObjects, signal) {
  // Restored functions may run during CHECK validation. Keep every restored-data query non-superuser.
  const env = isolatedEnvironment(directory, database, 'restore_owner');
  const catalogEnv = { ...env, PGOPTIONS: `${env.PGOPTIONS} -c search_path=pg_catalog` };
  // Only built-in system catalog reads use the bootstrap role; subscription metadata is privileged.
  let isolation;
  const adminEnv = isolatedEnvironment(directory, database);
  adminEnv.PGOPTIONS += ' -c search_path=pg_catalog';
  try { isolation = JSON.parse(await sql(config, adminEnv,
    "SELECT pg_catalog.json_build_object('networkObjects',(SELECT pg_catalog.count(*) FROM pg_catalog.pg_foreign_server)+(SELECT pg_catalog.count(*) FROM pg_catalog.pg_subscription),'version',pg_catalog.current_setting('server_version_num')::integer,'database',pg_catalog.current_database(),'listenAddresses',pg_catalog.current_setting('listen_addresses'),'socket',pg_catalog.current_setting('unix_socket_directories'))", signal, 4096));
  } catch { fail('RESTORE_ISOLATION_VERIFICATION_FAILED'); }
  if (isolation.database !== database || !database.endsWith('_test') || isolation.listenAddresses !== '' || isolation.socket !== env.PGHOST ||
      Math.floor(isolation.version / 10000) !== 18 || isolation.networkObjects !== 0) fail('RESTORE_ISOLATION_VERIFICATION_FAILED');
  let catalog;
  try { catalog = JSON.parse(await sql(config, catalogEnv, catalogQuery, signal)); } catch { fail('RESTORE_CATALOG_QUERY_FAILED'); }
  if (!Array.isArray(catalog.tables) || catalog.tables.length !== archiveObjects.tables) fail('RESTORE_TABLE_COUNT_MISMATCH');
  if (catalog.invalidIndexes !== 0) fail('RESTORE_INVALID_INDEXES');
  if (catalog.constraints.topLevelForeignKeys !== archiveObjects.foreignKeys ||
      catalog.indexes < archiveObjects.indexes + catalog.constraints.primaryKeys + catalog.constraints.unique ||
      catalog.constraints.primaryKeys + catalog.constraints.unique + catalog.constraints.checks + catalog.constraints.exclusions < archiveObjects.constraints) fail('RESTORE_CATALOG_COUNT_MISMATCH');
  // NOT VALID source constraints can legitimately survive a dump. Report them, and test their rows in the isolated copy.
  const invalidConstraints = await sql(config, catalogEnv,
    "SELECT coalesce(json_agg(json_build_object('schema',n.nspname,'table',c.relname,'name',k.conname)),'[]'::json) FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE NOT k.convalidated AND k.contype IN ('c','f') AND n.nspname !~ '^pg_' AND n.nspname<>'information_schema'", signal);
  let constraints;
  try { constraints = JSON.parse(invalidConstraints); } catch { fail('RESTORE_CATALOG_QUERY_FAILED'); }
  for (const constraint of constraints) {
    await sql(config, env, `ALTER TABLE ${identifier(constraint.schema)}.${identifier(constraint.table)} VALIDATE CONSTRAINT ${identifier(constraint.name)}`, signal);
  }
  const tableRows = [];
  for (const table of catalog.tables) {
    const rows = await sql(config, catalogEnv, `SELECT pg_catalog.count(*)::text FROM ONLY ${qualified(table)}`, signal, 128);
    if (!/^\d+$/.test(rows)) fail('RESTORE_ROW_COUNT_INVALID');
    tableRows.push({ schema: table.schema, table: table.name, rows });
  }
  const readPaths = [];
  for (const [name, columns] of Object.entries(RESTORE_PROFILES[config.profile])) {
    const table = catalog.tables.find(table => table.schema === 'public' && table.name === name);
    if (!table || table.primaryKeys !== 1 || columns.some(column => !table.columns?.includes(column))) fail('RESTORE_REQUIRED_SCHEMA_MISSING');
    await sql(config, catalogEnv, `SELECT pg_catalog.count(*) FROM (SELECT ${columns.map(identifier).join(',')} FROM ${qualified(table)} WHERE false) AS readable`, signal, 128);
    readPaths.push({ schema: 'public', table: name, columns, readable: true });
  }
  let mailReadiness;
  if (config.profile === 'mail') {
    const expected = Object.entries(MAIL_PRE_AUTH_MIGRATIONS).map(([name, hash]) => `('${name}','${hash}')`).join(',');
    let history;
    try { history = JSON.parse(await sql(config, catalogEnv, `WITH expected(name,sha256) AS (VALUES ${expected}),
      recorded_tenants AS (SELECT DISTINCT initial_tenant FROM public.mail_schema_migrations WHERE initial_tenant IS NOT NULL)
      SELECT json_build_object(
        'migrationCount',(SELECT count(*) FROM public.mail_schema_migrations),
        'matchingMigrations',(SELECT count(*) FROM public.mail_schema_migrations h JOIN expected e ON h.name=e.name AND h.sha256=e.sha256),
        'distinctInitialTenants',(SELECT count(*) FROM recorded_tenants),
        'validInitialTenants',(SELECT coalesce(bool_and(initial_tenant ~ '^[a-zA-Z0-9_-]{1,32}$' AND initial_tenant IS NOT NULL),false) FROM public.mail_schema_migrations),
        'initialTenantMerchantExists',(SELECT count(*) FROM recorded_tenants)=1 AND EXISTS(SELECT 1 FROM public.merchants m JOIN recorded_tenants t ON m.id=t.initial_tenant),
        'senderDomainVerified',(SELECT count(*) FROM recorded_tenants)=1 AND EXISTS(SELECT 1 FROM public.mail_domains d JOIN recorded_tenants t ON d.tenant_id=t.initial_tenant WHERE d.domain='chatvice.app' AND d.status='verified'),
        'obsoleteSignupIndexAbsent',NOT EXISTS(SELECT 1 FROM pg_catalog.pg_indexes WHERE schemaname='public' AND indexname='mail_public_signups_one_contact_idx'),
        'customerAuthTablesAbsent',NOT EXISTS(SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname IN ('mail_customer_auth_deliveries','mail_customer_auth_nonces')))
      `, signal, 4096)); } catch { fail('RESTORE_MAIL_READINESS_QUERY_FAILED'); }
    const expectedMigrationCount = Object.keys(MAIL_PRE_AUTH_MIGRATIONS).length;
    const migrationHistoryVerified = history.migrationCount === expectedMigrationCount && history.matchingMigrations === expectedMigrationCount;
    const recordedInitialTenantConsistent = history.distinctInitialTenants === 1 && history.validInitialTenants === true;
    const preAuthSchemaVerified = catalog.tables.length === MAIL_PRE_AUTH_TABLES.length && catalog.tables.every(table => table.schema === 'public' && MAIL_PRE_AUTH_TABLES.includes(table.name));
    const preAuthHistoryReady = migrationHistoryVerified && recordedInitialTenantConsistent && history.initialTenantMerchantExists === true && history.obsoleteSignupIndexAbsent === true && history.customerAuthTablesAbsent === true;
    // This evidence refers to the restored history's tenant, not to an unread deployment environment.
    // Sender readiness is separate: a faithful backup may preserve a domain that is not yet verified.
    mailReadiness = { expectedMigrationCount, migrationCount: history.migrationCount, migrationHistoryVerified,
      distinctInitialTenants: history.distinctInitialTenants, recordedInitialTenantConsistent,
      recordedInitialTenantMerchantExists: history.initialTenantMerchantExists === true,
      obsoleteSignupIndexAbsent: history.obsoleteSignupIndexAbsent === true, customerAuthTablesAbsent: history.customerAuthTablesAbsent === true,
      senderDomainVerified: history.senderDomainVerified === true, preAuthSchemaVerified, preAuthHistoryReady,
      customerAuthDeliveryReady: preAuthSchemaVerified && preAuthHistoryReady && history.senderDomainVerified === true };
  }
  return { tableCount: catalog.tables.length, indexCount: catalog.indexes, invalidIndexes: catalog.invalidIndexes,
    constraints: { ...catalog.constraints, validatedInRehearsal: constraints.length },
    schemaSha256: sha256(JSON.stringify(catalog.tables)), tableRows, readPaths, ...(mailReadiness ? { mailReadiness } : {}) };
}

export async function runRestoreCheck(env = process.env, { storage, tempRoot = tmpdir(), signal, log = () => {} } = {}) {
  const config = parseRestoreConfig(env);
  if (process.getuid?.() === 0) fail('RESTORE_UNPRIVILEGED_OS_USER_REQUIRED');
  const timeout = AbortSignal.timeout(config.timeoutMs);
  signal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const directory = await mkdtemp(join(tempRoot, 'chatvice-db-restore-'));
  await chmod(directory, 0o700);
  let ownStorage = false, server, result;
  try {
    const disk = await statfs(directory);
    if (disk.bavail * disk.bsize < 4 * config.maxBytes + 256 * 1024 * 1024) fail('RESTORE_TEMP_SPACE_INSUFFICIENT');
    if (!storage) { storage = createStorage(config.storage); ownStorage = true; }
    const key = `${config.prefix}${config.scope}/${config.backupId}.cvpg`;
    const manifestFile = join(directory, 'manifest.json'), encrypted = join(directory, 'archive.cvpg'), archive = join(directory, 'archive.dump');
    await download(storage, `${key}.json`, manifestFile, 16384, config.manifestHash, undefined, signal);
    let manifest;
    try { manifest = JSON.parse(await readFile(manifestFile, 'utf8')); } catch { fail('RESTORE_MANIFEST_INVALID'); }
    verifyManifest(manifest, config);
    await download(storage, key, encrypted, config.maxBytes + 36, config.encryptedHash, manifest.encrypted.bytes, signal);
    const opened = await openBackupFile(encrypted, archive, config.encryptionKey, config.maxBytes, signal);
    if (opened.bytes !== manifest.archive.bytes || opened.sha256 !== config.plaintextHash) fail('RESTORE_PLAINTEXT_HASH_MISMATCH');
    await rm(encrypted);
    log({ phase: 'archive-authenticated', backupId: config.backupId, scope: config.scope });
    const pgEnvironment = isolatedEnvironment(directory);
    for (const binary of Object.values(config.binaries)) {
      const version = await runPostgres(binary, ['--version'], pgEnvironment, { maxBytes: 4096, signal });
      if (!/\(PostgreSQL\) 18\./.test(version.text)) fail('POSTGRES_18_REQUIRED');
    }
    const archiveObjects = inspectArchiveCatalog((await runPostgres(config.binaries.restore, ['--list', archive], pgEnvironment, { signal })).text);
    await mkdir(join(directory, 'socket'), { mode: 0o700 });
    await runPostgres(config.binaries.initdb, ['--pgdata', join(directory, 'data'), '--username=restore_admin', '--auth-local=trust', '--auth-host=reject', '--encoding=UTF8', '--locale=C.UTF-8', '--no-instructions'], pgEnvironment, { signal });
    server = await startServer(config, directory, signal);
    const database = `restore_${randomBytes(12).toString('hex')}_test`;
    await sql(config, pgEnvironment, 'CREATE ROLE restore_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', signal);
    await sql(config, pgEnvironment, `CREATE DATABASE ${identifier(database)} OWNER restore_owner TEMPLATE template0`, signal);
    await runPostgres(config.binaries.restore, ['--no-password', '--exit-on-error', '--single-transaction', '--no-owner', '--no-privileges', '--no-comments', '--no-tablespaces', '--no-subscriptions', '--dbname', database, archive],
      isolatedEnvironment(directory, database, 'restore_owner'), { signal, maxBytes: 4096 });
    log({ phase: 'archive-restored', backupId: config.backupId, scope: config.scope });
    const evidence = await verifyRestoredDatabase(config, directory, database, archiveObjects, signal);
    result = { phase: 'complete', version: 1, backupId: config.backupId, scope: config.scope, profile: config.profile,
      manifestSha256: config.manifestHash, encryptedSha256: config.encryptedHash, archiveSha256: config.plaintextHash,
      restoredAt: new Date().toISOString(), serverMajor: 18, archiveAuthenticated: true, restoreTested: true,
      socketOnly: true, sourceDatabaseConnected: false, archiveObjects, ...evidence };
  } finally {
    // Success is logged only after the exact child postmaster has stopped and its private cluster is erased.
    await server?.stop();
    if (ownStorage) storage?.close();
    await rm(directory, { recursive: true, force: true });
  }
  log(result);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once('SIGINT', abort); process.once('SIGTERM', abort);
  try {
    if (process.argv.length !== 3 || process.argv[2] !== 'check') fail('USE_CHECK_COMMAND');
    await runRestoreCheck(process.env, { signal: controller.signal, log: event => console.log(JSON.stringify(event)) });
  } catch (error) {
    console.error(JSON.stringify({ phase: 'failed', code: error instanceof BackupFailure ? error.code : 'RESTORE_OPERATION_FAILED' }));
    process.exitCode = 1;
  } finally { process.removeListener('SIGINT', abort); process.removeListener('SIGTERM', abort); }
}
