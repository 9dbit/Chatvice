# Central customer authentication mail

## Scope

The isolated Chatvice Mail service accepts the Core application's customer login,
signup, email-link verification, and PIN-reset codes. Core remains responsible for
identity checks, generating and validating single-use codes, expiry, rate limits,
and session revocation. This service only delivers the predefined authentication
message. It neither creates a customer session nor grants mailbox/admin access.

The feature ships disabled. No credentials, live sends, provider configuration,
database migration, or deployment are performed by this code change.

## Signed request contract

`POST /api/internal/customer-auth/send`, `Content-Type: application/json`, max 2048 bytes:

```json
{
  "version": 1,
  "idempotencyKey": "challenge-uuid",
  "purpose": "pin_reset",
  "to": "normalized@example.invalid",
  "code": "123456",
  "expiresAt": "2026-12-01T12:05:00.000Z"
}
```

The example UUID is a placeholder: actual requests require a UUID. Allowed purposes
are `login`, `signup`, `pin_reset`, and `link_email`. The destination must already be
normalized and contain one email address. Codes contain exactly six decimal digits.
Expiry must be 15 seconds to 10 minutes in the future. Extra fields (including
sender, subject, HTML, CC, BCC, or arbitrary links) are rejected.

Headers:

- `X-Chatvice-Timestamp`: Unix seconds, within 300 seconds of the Mail clock.
- `X-Chatvice-Nonce`: fresh random UUID for each HTTP attempt.
- `X-Chatvice-Signature`: lowercase hex HMAC-SHA256 of the canonical string below.

```text
POST
/api/internal/customer-auth/send
<timestamp>
<nonce>
<hex SHA256 of exact UTF-8 request body>
```

The HMAC key is the **exact UTF-8 text** in `CHATVICE_MAIL_SERVICE_SECRET`, not its
hex-decoded bytes. No browser `Origin`, alternate URL/query, admin cookie, or Mail
login session substitutes for service authentication. Register this route before
the general JSON body parser so verification uses the original bytes.

Core retries keep the exact body and challenge idempotency key and use a fresh
nonce/signature. A request whose identical challenge has already been durably
queued or sent returns the same opaque `deliveryId`. Reusing a nonce or changing
the payload for an existing challenge returns 409. The payload digest and recipient
rate-limit key are HMACs rather than public hashes of a low-entropy OTP.

## Delivery and retention

- 202 `{ "accepted": true, "deliveryId": "..." }` means a durable queue acceptance,
  not proof that the destination inbox received the message.
- Authentication failures return 401; invalid bounded requests 400; replay/conflict
  409; a five-new-challenges-per-recipient/ten-minute burst limit 429; missing
  configuration, unverified domain, terminal previous failure, or persistence error
  503. Response bodies omit destination and code.
- The provider-ready fixed message is encrypted with Mail's existing AES-GCM
  encryption and a dedicated field purpose; only ciphertext resides in the queue.
- Workers claim rows atomically with `FOR UPDATE SKIP LOCKED` and a 60-second lease.
  A claim token prevents a late worker from overwriting another worker's result.
- The existing Resend adapter supplies stable `chatvice-mail/<delivery UUID>`
  idempotency keys. Encrypted rendered payloads remain identical across retries.
- A worker retries transient/ambiguous transport failures at most eight times while
  the code remains valid. Expired or nearly expired codes are never newly sent.
- Success, terminal failure, or expiry removes the encrypted recipient/code payload.
  Opaque delivery metadata remains seven days; replay nonces remain only through
  their signature acceptance window. No OTP, recipient, secret, or provider error
  body is logged.
- The configured sender must be on the verified `chatvice.app` domain for the
  initial isolated Mail tenant. Provider authorization is still required. A revoked
  Mail domain or changed sender stops queued deliveries safely.

## Configuration and activation order

Mail requires its existing isolated role, outbound Resend configuration, stable
Mail encryption key, initial tenant, and the following new server-only values:

```dotenv
CHATVICE_MAIL_CUSTOMER_AUTH_ENABLED=false
CHATVICE_MAIL_SERVICE_SECRET=
CHATVICE_MAIL_CUSTOMER_AUTH_FROM=
```

Generate a new 32-byte random secret represented as 64 hex characters, shared only
with Core. It must not reuse session, router, or inbound-signature secrets. The sender
must be an already authorized Resend address at `chatvice.app`. Keep secrets out of
client builds, logs, source control, and ordinary chat messages.

1. Apply `20261201_chatvice_mail_customer_auth_v8.sql` through the guarded isolated
   installer on the intended Mail database. It accepts the exact eight-file v7
   history, preserves existing history/accounts/mail, and rejects drift or
   unrecorded tables. Do not run it against Core's database.
2. Configure the shared service secret and authorized sender in the target Mail
   environment; configure Core's HTTPS Mail origin and matching secret.
3. Enable the Mail feature, then verify `/health` and a synthetic integration with
   a mocked provider in staging. The health route checks required tables when enabled.
4. Complete an authorized real mailbox acceptance test before enabling Core's
   customer-facing email flow. Verify signup/login, PIN reset, rate limits, and
   invalidated sessions, then record the deployment and acceptance evidence.

For shared-secret rotation, let active challenges drain/expire before switching
both services together; the short-lived request digest is keyed by that secret.

## Verification

Local tests use a new disposable database and synthetic Resend transport only:

```sh
CHATVICE_MAIL_INTEGRATION_DB=isolated-ci DATABASE_URL=<local-disposable-postgres-url> \
node --import tsx --test server/mail/customer-auth.test.ts \
  server/mail/customer-auth.integration.test.ts server/mail/app-schema.test.ts
```

Tests exercise forged and stale signatures, raw-body integrity, strict payload
validation, disabled/unverified senders, encrypted queue records, concurrent
idempotency/nonces/worker claims, provider retries/failures, stale leases, code
expiry, rate limits, and migration from the recorded live v7 history.

Mail CI is pinned to `ubuntu-24.04` so the repository's Playwright version is not
unexpectedly run on a newer incompatible distribution. Existing browser and
container checks remain in place.
