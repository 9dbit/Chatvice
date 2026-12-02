# Guarded PostgreSQL logical backup runner

This independent, one-shot job creates an encrypted PostgreSQL custom-format
archive in private S3-compatible storage. It does not deploy an application,
modify source data, restore a database, delete objects, or configure a schedule.
It is separate from application startup and application migration commands.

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

## Validation and recovery rehearsal

The workflow `.github/workflows/database-backup.yml` builds the actual image and
runs its tests against PostgreSQL 18 and a local HTTPS S3 fixture using synthetic
credentials. It requires the integration test instead of allowing a skip.
Coverage includes exact source guards, inherited-environment isolation, key and
size policy, AES-GCM tampering, private permissions, preservation of existing
files, sanitized errors, signed conditional writes, actual SDK addressing for
path and virtual-host styles, corrupt readback refusal,
full native dump/restore, Unicode/JSON/binary records and restored indexes.

For local checks, install only the runner's isolated dependencies:

```bash
npm ci --prefix config/db-backup-runtime --ignore-scripts
node --test script/database-backup.test.mjs
```

The native integration test needs `BACKUP_TEST_DATABASE_URL` to a disposable
loopback PostgreSQL database whose name ends in `_test`, native PostgreSQL 18
clients, and `openssl`. Set `BACKUP_REQUIRE_INTEGRATION=true` to make missing
integration configuration a failure. The test creates synthetic records, backs
them up, restores them to a new database, compares content and index evidence,
then removes its fixtures. It refuses remote databases.

For a real recovery rehearsal, download the selected private archive and its
manifest through the approved storage path. Verify the manifest's ciphertext
hash, place the archive in a private directory, and supply the retained backup
key through the secret mechanism. The exported `openBackupFile` function can
authenticate it to a new file in that private directory. Never pass plaintext
from an unsuccessful decryption to PostgreSQL. Compare the resulting plaintext
hash with the manifest, then restore only into a newly created, isolated target
using PostgreSQL 18 `pg_restore`, with no production source URL in the command.
Validate expected tables, records, constraints, ownership/permissions, and the
application's critical read paths before recording recovery success.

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
