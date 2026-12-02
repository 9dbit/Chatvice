# Guarded PostgreSQL logical backup and recovery checks

The independent, one-shot backup job creates an encrypted PostgreSQL custom-format
archive in private S3-compatible storage. It does not deploy an application,
modify source data, restore a database, delete objects, or configure a schedule.
It is separate from application startup and application migration commands.
The companion recovery checker described below restores a selected archive only
into a new, disposable local PostgreSQL cluster.

## What a successful result proves

The job pins an exact database name and connection hostname, confirms the
connected database identity, and requires PostgreSQL 18 client tools. It runs
`pg_dump` in a read-only session with a lock timeout and an overall deadline.
The archive is encrypted with a dedicated 256-bit AES-GCM key, uploaded to a new
unique object with `If-None-Match: *`, downloaded in full, and checked against its
SHA-256 digest. Decryption must authenticate before the private plaintext is
passed to `pg_restore`. Both catalog inspection and decoding every archive data
block must succeed before the job writes and reads back a success manifest.

The JSON success event explicitly reports `restoreTested: false`. Reading and
decoding an archive is not a database restore or proof that an application can
recover. A separate restore into an isolated, disposable database and application
acceptance checks remain necessary before a production migration.

PostgreSQL logical dumps do not include cluster-wide roles, tablespaces, database
server configuration, external media, or application encryption keys. Preserve
those separately under the existing recovery procedure. When multiple services
have separate databases, back up and verify each source separately.

## Runtime

Build with `Dockerfile.db-backup`. The image contains Node 22, PostgreSQL 18 native
client tools from PostgreSQL's signed package repository, and the isolated locked
AWS S3 SDK dependency. It contains no application source beyond the runner and
runs as the unprivileged `node` user. It exposes no network listener.

The entry point is `node script/database-backup.mjs create`. It refuses to run
until `BACKUP_OPERATION=create-verified` and every required guard is configured.
Use an ephemeral one-shot service with restart disabled; configure a schedule
only as separately approved operational work. The job uses no persistent local
volume. Ensure the ephemeral filesystem has at least twice the configured
maximum archive size plus 16 MiB of free space.

## Required configuration

All names and examples below are synthetic. Reference secrets through the
deployment provider's secret mechanism. Never paste connection URLs, keys or
object contents into public pull requests, logs, or command arguments.

| Variable | Purpose |
| --- | --- |
| `BACKUP_OPERATION=create-verified` | Explicitly enables the one-shot write. |
| `DATABASE_URL` | Source PostgreSQL connection URL from the intended database service. |
| `BACKUP_EXPECTED_DATABASE` | Exact database name independently checked against application configuration. |
| `BACKUP_EXPECTED_HOST` | Exact source hostname independently checked against application configuration. |
| `BACKUP_SSLMODE` | Explicit `disable`, `require`, `verify-ca`, or `verify-full`; use the mode required by the verified network route. |
| `BACKUP_SSL_ROOT_CERT` | Optional absolute CA certificate path for verified TLS. |
| `BACKUP_ENCRYPTION_KEY` | Dedicated random 32-byte key encoded as exactly 64 hex characters; retain securely and independently of the backup service. |
| `BACKUP_SCOPE` | Nonsecret label, such as `example-mail`, containing lowercase letters, numbers and hyphens. |
| `BACKUP_OBJECT_PREFIX` | Dedicated prefix, such as `database-backups/v1/`; no other storage area is accepted. |
| `BACKUP_STORAGE_PRIVATE=confirmed` | Operator acknowledgment that this bucket is private. The runner cannot determine every provider's public-access policy. |
| `BACKUP_S3_ENDPOINT` | HTTPS-only S3-compatible origin, without credentials, path, query or fragment. |
| `BACKUP_S3_BUCKET` | Verified private destination bucket. |
| `BACKUP_S3_REGION` | Provider's signing region; defaults to `auto`. |
| `BACKUP_S3_URL_STYLE` | `path` (default, suitable for an R2 path-style endpoint) or `virtual` (bucket subdomain). Set the style required by the provider's credentials metadata. |
| `BACKUP_S3_ACCESS_KEY_ID` | Dedicated destination credential or a verified secret reference. |
| `BACKUP_S3_SECRET_ACCESS_KEY` | Matching secret. |
| `BACKUP_S3_SESSION_TOKEN` | Optional temporary-credential session token. |
| `BACKUP_MAX_BYTES` | Optional custom-archive limit in bytes; default and hard maximum 536870912 (512 MiB). |
| `BACKUP_TIMEOUT_MS` | Optional overall deadline; default 900000, maximum 1800000. |

Only `sslmode` is accepted in the connection URL's query. Conflicting TLS modes,
extra connection options, missing credentials, mismatched names or hosts, and
unsupported server versions fail before an upload. PostgreSQL children receive
an explicit minimal environment; the database URL and storage secrets are never
placed in their command line. `PG_DUMP_BIN`, `PG_RESTORE_BIN`, and `PSQL_BIN` are
optional trusted operator overrides for native client paths; the job still
checks each tool's major version.

Before using an existing bucket, verify private access and scope the backup
credential to `PutObject` and `GetObject` under the approved backup prefix.
The job does not request a public ACL or expose a public URL. It cannot change
bucket policies. Provider configuration must enforce the intended access scope.
Railway-managed buckets are private and expose endpoint, bucket, region and
credential references to services in the same environment. Their current
documentation uses virtual-hosted addressing: set `BACKUP_S3_URL_STYLE=virtual`
when that is the bucket's stated URL style, and reference the provider's base
`ENDPOINT` and actual S3 `BUCKET` separately. Do not put a bucket subdomain into
`ENDPOINT` or substitute a display name for `BUCKET`. Existing R2 endpoints can
retain the default `path` mode. No credential value needs to be copied or logged.
Virtual mode rejects IP endpoints and dotted bucket names because the SDK could
otherwise silently use path addressing for those combinations over HTTPS.
Verify that the provider supports conditional `PutObject`; an unsupported or
failed condition is a failed backup, and the job never falls back to an
unconditional write. Retention, lifecycle deletion, and key rotation are separate
operations and are not performed here.

## Objects, limits and failure behavior

Each invocation creates a timestamp plus random UUID beneath its scope:

```text
database-backups/v1/example-mail/<timestamp>-<uuid>.cvpg
database-backups/v1/example-mail/<timestamp>-<uuid>.cvpg.json
```

Both writes use a non-overwrite condition and the SDK makes one attempt per
operation. The manifest appears only after full archive readback, authentication
and decoding succeed, and its own readback is verified before completion. A
network failure can leave an archive or manifest whose outcome is uncertain.
Do not automatically delete it or reinterpret it as a verified success. Inspect
the job result and recover with a new explicitly requested invocation. A new
invocation always uses a fresh UUID and preserves previous objects.

Temporary directories use mode 0700 and temporary files use mode 0600. The runner
streams large objects, enforces independent byte limits and removes temporary
files on success or failure. Authentication failures remove any incomplete
plaintext before a restore tool can read it. SIGINT and SIGTERM abort active
work and trigger cleanup; sudden process or host loss can still prevent cleanup,
so keep this job on ephemeral storage.

Logs contain only fixed failure codes and nonsecret completion evidence. They
exclude connection URLs, hostname and database name, storage endpoint, bucket,
object key, PostgreSQL stderr, encryption keys, and raw database contents. Keep
the nonsecret scope label generic when logs have a wider audience.

## One-shot isolated recovery checker

Build `Dockerfile.db-restore-check`; its entry point is
`node script/database-restore-check.mjs check`. Use a separate ephemeral service,
restart disabled, with no persistent volume, public domain or published port.
Do not supply a production `DATABASE_URL`, source database credentials or an
external restore target. The runner creates its own random `_test` database;
explicit restore URLs, hosts, database names and `latest` selectors are refused.

The standard deployment configuration has 19 variables: one build selector and
18 runner settings. The limits and storage defaults are made explicit here for
review; optional credentials and trusted binary overrides are listed separately.

| Category | Variables and requirements |
| --- | --- |
| Build selection (1) | `RAILWAY_DOCKERFILE_PATH=Dockerfile.db-restore-check` when using Railway; another host should select that Dockerfile through its build configuration. |
| Operation (1) | `BACKUP_OPERATION=restore-isolated`. |
| Exact archive (1) | `BACKUP_RESTORE_ID`: exact completed backup ID; no newest/latest lookup. |
| Independent integrity evidence (3) | `BACKUP_RESTORE_MANIFEST_SHA256`, `BACKUP_RESTORE_ENCRYPTED_SHA256`, `BACKUP_RESTORE_PLAINTEXT_SHA256`: three distinct evidence fields, each exactly 64 lowercase hexadecimal characters, copied through the private deployment configuration from the verified backup record. Do not trust values learned only from the just-downloaded manifest. |
| Profile (1) | `BACKUP_RESTORE_PROFILE=core` or `mail`, matching the selected source archive. Profiles validate pre-migration read paths; new auth/payment tables are not prerequisites. |
| Retained decryption key (1) | `BACKUP_ENCRYPTION_KEY`: the independently retained key for this archive, referenced through the secret mechanism. |
| Object selection (2) | `BACKUP_SCOPE` and `BACKUP_OBJECT_PREFIX`: exact original scope and approved backup prefix. |
| Private-storage acknowledgment (1) | `BACKUP_STORAGE_PRIVATE=confirmed`. |
| Existing storage (6) | `BACKUP_S3_ENDPOINT`, `BACKUP_S3_BUCKET`, `BACKUP_S3_REGION`, `BACKUP_S3_URL_STYLE`, `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY`: reference the existing private storage with its correct addressing style. Scope credentials to `GetObject` for the selected backup area where the provider supports it. |
| Bounds (2) | `BACKUP_MAX_BYTES` and `BACKUP_TIMEOUT_MS`: same archive ceiling as creation; defaults are 512 MiB and 900000 ms, with a maximum deadline of 1800000 ms. |

`BACKUP_S3_SESSION_TOKEN` is optional for temporary storage credentials. Trusted
operator overrides `PG_INITDB_BIN`, `PG_SERVER_BIN`, `PG_RESTORE_BIN` and `PSQL_BIN`
are optional; all tools must still be PostgreSQL 18. Require at least
`4 * BACKUP_MAX_BYTES + 256 MiB` free before starting, and allow more space for
expanded database contents. Keep all real selectors, hashes, credentials and
completion records in the private operational record, not public examples.

The checker reads only the exact manifest and archive through `GetObject`.
It performs no object writes, deletes, policy changes or enumeration. Manifest
hash, format, ID, scope and integrity fields must match before archive use;
the full encrypted hash, authenticated AES-GCM decryption and plaintext hash
must pass before restore. The original manifest remains immutable with
`restoreTested:false`; the rehearsal emits separate evidence rather than editing
that historical claim.

The image runs as the nonroot `node` user and the script refuses root. PostgreSQL
listens only on a private Unix socket, with TCP listening disabled. The fresh
cluster rejects host authentication. Restore and restored-data queries run as
a restricted database owner, not the bootstrap superuser; only built-in system
catalog isolation checks use the bootstrap role. PostgreSQL children receive a
minimal environment without storage/decryption credentials or inherited source
connection settings. The archive guard rejects foreign-data/network objects,
subscriptions and extensions other than `plpgsql`. This is a controlled recovery
job for selected trusted backups, not a general-purpose untrusted-SQL sandbox.

Success requires a full transactional native restore, archive/catalog agreement,
valid indexes, constraint checks, per-table row counts and profile column-read
checks. The completion event has `phase:"complete"`, `archiveAuthenticated:true`,
`restoreTested:true`, `socketOnly:true`, `sourceDatabaseConnected:false`, plus the
three bound hashes, catalog counts, `schemaSha256`, `tableRows` and `readPaths`.
These are schema/count metadata, not personal record values. A completed restore
does not prove the application or external providers are ready.

For the `mail` profile, inspect the separate `mailReadiness` object. Its
`preAuthSchemaVerified` checks the exact 20-table public schema;
`preAuthHistoryReady` checks the eight known migration names/checksums, a single
valid recorded initial tenant, its merchant row, the obsolete signup index's
absence and the upcoming auth tables' absence. `senderDomainVerified` checks the
sender-domain predicate for that restored-history tenant. The combined field
`customerAuthDeliveryReady` requires all three results. Despite its name, this
field proves only restored database prerequisites: it does not compare an unread
deployment environment, install the new auth tables, verify provider credentials
or prove inbox delivery. A faithful restore may complete with false Mail
readiness fields; block the dependent rollout and resolve those separate gates.

Private directories/files use modes 0700/0600. Success is emitted only after the
exact child postmaster stops and its disposable cluster/archive files are
removed. SIGINT, SIGTERM, deadlines and failures trigger cleanup; abrupt host
loss still requires ephemeral storage. Failure emits a fixed code and exits
nonzero, without raw PostgreSQL errors or database contents. Preserve the source
archive and investigate rather than interpreting partial progress as success.

## Validation and recovery rehearsal

The workflow `.github/workflows/database-backup.yml` builds the actual image and
runs its tests against PostgreSQL 18 and a local HTTPS S3 fixture using synthetic
credentials. It requires the integration test instead of allowing a skip.
Coverage includes exact source guards, inherited-environment isolation, key and
size policy, AES-GCM tampering, private permissions, preservation of existing
files, sanitized errors, signed conditional writes, actual SDK addressing for
path and virtual-host styles, corrupt readback refusal,
full native dump/restore, Unicode/JSON/binary records and restored indexes.

The companion `.github/workflows/database-restore-check.yml` builds the actual
nonroot restore image and runs the complete native Core and Mail restore suite
with `BACKUP_REQUIRE_INTEGRATION=true` and Docker `--network none`. It covers
exact selectors/hashes, authenticated decryption, tampering and failure cleanup,
credential isolation, profile read paths and separate Mail readiness positives
and negatives. It also checks that the normal unconfigured entry point refuses
to run. A host-only syntax/unit check is not a replacement for this Docker gate.

For local checks, install only the runner's isolated dependencies:

```bash
npm ci --prefix config/db-backup-runtime --ignore-scripts
node --test script/database-backup.test.mjs
node --test script/database-restore-check.test.mjs
```

The native integration test needs `BACKUP_TEST_DATABASE_URL` to a disposable
loopback PostgreSQL database whose name ends in `_test`, native PostgreSQL 18
clients, and `openssl`. Set `BACKUP_REQUIRE_INTEGRATION=true` to make missing
integration configuration a failure. The test creates synthetic records, backs
them up, restores them to a new database, compares content and index evidence,
then removes its fixtures. It refuses remote databases.

For a real recovery rehearsal, run the isolated checker above against the exact
archive and independent evidence from the completed backup. Its success proves
that archive restored under the documented profile. Ownership/permissions,
external media/key recovery and live application/provider acceptance remain
separate requirements; the checker deliberately does not restore production.

Implementation or synthetic test success alone does not establish a production
backup. Record the exact source identity, job image/commit, completed backup ID,
secure key custody, readback evidence and isolated restore evidence in the
private release record before treating this as a migration prerequisite met.

## References

- [PostgreSQL 18 pg_dump](https://www.postgresql.org/docs/18/app-pgdump.html)
- [PostgreSQL 18 pg_restore](https://www.postgresql.org/docs/18/app-pgrestore.html)
- [PostgreSQL Debian repository and signing key](https://www.postgresql.org/download/linux/debian/)
- [Amazon S3 conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html)
- [Railway private buckets, URL styles and references](https://docs.railway.com/storage-buckets)
