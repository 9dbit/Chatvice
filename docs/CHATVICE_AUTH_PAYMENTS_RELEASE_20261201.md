# Customer authentication and payments release plan

This document describes the application changes, reproducible validation and
release sequence. Deployment identifiers, live database references, credentials
and recovery evidence belong in the operator's private runbook.

## Intended outcome

Customer email OTP and Forgot PIN use the signed Chatvice Mail delivery API.
Existing phone-and-PIN login remains available. Verified email enrollment,
purpose-bound challenges, expiry, replay protection and session revocation protect
account recovery.

New 12Pay checkout is retired. Historical callbacks and status polling remain
available with credentials pinned to the original order. One-time PayPal checkout
uses server-priced, owner-bound intents and verified capture outcomes. E2Pay is
prepared behind explicit merchant-contract and callback-readiness gates.

## Corrective changes

| Area | Result |
| --- | --- |
| Legacy coin polling | Payment confirmation becomes `PAID_BUT_NOT_CREDITED`; it does not fabricate coin delivery or a credit timestamp. |
| Historical payment identity | Polls compare the stored provider reference and exact amount; credentials resolve against the original merchant order. Missing bindings cannot use the current default gateway. |
| Legacy merchant payments | Subscription and add-on payments enter `paid_review` instead of receiving separate, non-atomic entitlement writes from status endpoints. |
| Concurrent failure and expiry | Conditional transitions preserve verified funds and cannot clear a newer checkout pointer. |
| Legacy boosters | Only the verified stored transaction and immutable snapshot select the beneficiary and quota. Callback metadata cannot select another product path. An expiry winning the claim preserves verified funds for review; replays cannot grant quota twice. |
| Billing and checkout | A verified payment awaiting reconciliation shows a persistent payment-received notice. Polling/expiry stop, and the user is told not to pay again for that purchase. A return URL alone cannot claim activation. |
| Top-up security | Registered handlers are exercised for missing-key rejection, 30-minute HS256 issuance, rejection of HS384 and retired payment creation. |
| AI workflow | Ubuntu 24.04 is pinned to the environment supported by its browser dependencies. |

## Validation of the corrective source tree

| Check | Result |
| --- | --- |
| Payment integration on fresh local PostgreSQL | 26/26, including canonical snapshot dispatch, conflicting callback metadata, replay and legacy reconciliation regressions |
| Registered legacy status route behavior | 11/11, exercising the actual handlers with synthetic dependencies |
| Actual Chromium payment UI at 1280 px and 390 px | 28/28, including eight review-state scenarios |
| Registered top-up handlers and background-job safety | 6/6 |
| Top-up helper Vitest | 4/4 |
| No-send/no-charge provider-preflight tests | 5/5 |
| Integrated client/server production build | Passed |
| Repository TypeScript comparison | 264 existing diagnostics versus 265 at commit `78a217c`; no introduced file/error-code/source-statement signatures and one removed |

Provider and API responses in these tests are synthetic. No real customer message
or payment is sent. The complete repository TypeScript audit is not clean; the
comparison matches diagnostics by file, error code and source statement to account
for shifted source locations and checkout paths. Confirm the
required GitHub Actions checks on the exact revision selected for deployment.

Focused commands, using each workflow's disposable local database fixtures:

```sh
node --import tsx --test server/__tests__/customer-email-auth.integration.test.ts
node --import tsx --test server/__tests__/payment-engine.integration.test.ts
node --test server/__tests__/legacy-payment-routes.node.test.mjs
node --test script/chatvice-release-preflight.test.mjs
node --experimental-strip-types --test server/__tests__/postcutover-security.node.test.mjs
node scripts/customer-auth-browser.mjs
node scripts/payment-browser.mjs
node --import tsx script/build.ts
```

The integration suites create and modify tables. Auth requires its dedicated test
URL. Payment tests require matching `PAYMENTS_TEST_DATABASE_URL` and `DATABASE_URL`,
localhost and a database ending in `_test`. Never supply a live database to tests.

## Release sequence

### 1. Identify targets and verify recovery

Privately verify the application-to-database references and expected database/host
guards. Take a complete backup of each actual target, and record its completed
identity, timestamp, size, integrity verification and recovery procedure. A backup
request or a disposable CI restore exercise does not establish live recovery.

An encrypted logical backup is an alternative when a provider snapshot is not
available. Its runtime must have compatible PostgreSQL clients, a protected
backup key, private storage, unique object names, authenticated readback and archive
validation. A same-volume dump does not provide independent backup protection.

### 2. Release the compatible Mail service

Use the reviewed Mail revision and its guarded schema installer:

```sh
node scripts/mail-app-schema.mjs
```

Preserve the existing role, host, tenant and schema-history guards. Do not bypass
installer refusals. Wait for deployment success and a healthy Mail endpoint.
Health and queue acceptance are separate from actual inbox delivery.

### 3. Verify providers without sending or charging

Run the candidate Core preflight inside its authorized runtime with the intended
configuration. These command-scoped flags do not alter the running application:

```sh
CUSTOMER_EMAIL_AUTH_ENABLED=true \
PAYPAL_ENABLED=true PAYPAL_MODE=live \
PAYPAL_SUBSCRIPTIONS_ENABLED=false E2PAY_ENABLED=false \
node script/chatvice-release-preflight.mjs
```

Mail must report healthy/signature accepted/no message enqueued. The deliberately
invalid signed request cannot create a delivery. PayPal only obtains OAuth access
and reads the existing webhook; it must target the configured application origin
at `/api/paypal/webhook` and include `PAYMENT.CAPTURE.COMPLETED` or `*`.
Keep a feature disabled if its checks fail. Variable-name presence alone does not
prove that secrets match or credentials work.

### 4. Apply guarded Core migrations

After recovery and provider gates pass, run the migrations against the privately
confirmed target. Set both expected-database variables from that verified target.
The following commands intentionally contain no live connection or database name:

```sh
set -eu
: "${DATABASE_URL:?Database connection required}"
: "${CUSTOMER_AUTH_EXPECTED_DATABASE:?Confirmed auth target required}"
: "${PAYMENT_DATABASE_NAME:?Confirmed payment target required}"
test "$CUSTOMER_AUTH_EXPECTED_DATABASE" = "$PAYMENT_DATABASE_NAME"
node scripts/customer-auth-schema.mjs \
  --apply customer-email-auth-20261201 \
  --expect-database "$CUSTOMER_AUTH_EXPECTED_DATABASE"
PAYMENT_SCHEMA_APPLY=20261201_payment_engine \
  node script/payment-engine-migrate.mjs
node scripts/customer-auth-schema.mjs \
  --check --expect-database "$CUSTOMER_AUTH_EXPECTED_DATABASE"
node script/payment-engine-migrate.mjs --check
```

The runners verify immutable checksums and schema shape and own their transactions.
If a later step fails, preserve the completed migration and fix the refusal before
starting the candidate. Do not use schema push, delete tables or rewrite checksums.

### 5. Activate the reviewed Core revision

Preserve the established media-hydration/startup sequence and storage mounts.
Include preflight and migrations in the pre-deploy gate, and select the exact green
revision. Initial feature settings are:

| Setting | Gate |
| --- | --- |
| `CUSTOMER_EMAIL_AUTH_ENABLED=true` | Compatible Mail, accepted signing and completed auth migration |
| `PAYPAL_ENABLED=true`, `PAYPAL_MODE=live` | Accepted live credentials and webhook preflight |
| `E2PAY_ENABLED=false` | Remains off until merchant contract, credentials and callbacks are accepted |
| `PAYPAL_SUBSCRIPTIONS_ENABLED=false` | New recurring agreements remain off pending their separate acceptance |
| `PAYMENT_RECEIPTS_ENABLED=false` | Delivery activation requires separate sender/receipt acceptance |

After deployment success, inspect health, customer-auth configuration and payment
availability. Confirm email auth and existing PIN login are available, payment
schema is ready, PayPal is ready, E2Pay remains unavailable, new 12Pay is retired,
and new recurring subscriptions remain disabled.

### 6. Controlled acceptance and recovery

Use an explicitly authorized recipient/account for real OTP delivery, signup/login,
verified recovery-email linking, Forgot PIN, expiry/replay rejection and session
revocation. Historical profile emails are not verified recovery identities. A real
payment/refund acceptance must use an authorized transaction; preflight never charges.

Preserve schemas and history during recovery. Prefer disabling the affected feature
and a compatible forward correction. An older image may ignore new reset/payment
state, and an older Mail installer can reject newer schema history. Restoring a whole
database can discard subsequent mail, accounts or payments; require a concrete
recovery and reconciliation decision before any restore.
