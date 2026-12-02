# PayPal real sandbox acceptance — 3 December 2026

This run used the real PayPal JavaScript SDK, sandbox buyer approval, PayPal REST APIs, and signed webhooks. No live funds or production merchant records were used.

## Scope and isolation

- Production payment base: `f8d3124dc11ea6aa348f0ae6980da2060c21905c`.
- QA branch: `qa/paypal-sandbox-20261203`.
- Railway project: `40970ac6-3ce6-4d31-8d6a-555d2dd6fecf`.
- QA environment: `cutover-staging`, `08a3efa0-8a70-44db-a2fb-ca46ddb84b95`.
- QA service: `0cdd94f8-09f2-403a-afb3-06737a3e24a1`.
- QA origin: https://chatvice-paypal-sandbox-qa-cutover-staging.up.railway.app
- Initial successful QA deployment: `a6170145-b794-4ffd-8c48-e99b7fa332d3`, commit `52dc122b25a28a4bffc98654efa61474593acd2b`.
- Dedicated database: `chatvice_paypal_sandbox_20261203` on staging Postgres-c8Lq. The source database was not migrated or used as a payment fixture.
- Sandbox app: Chatvice Sandbox QA; webhook `23D54294L0334374F`.
- The host rejects live mode, the production environment, unexpected database hosts, enabled E2Pay, and enabled payment receipts before database initialization.
- The host uses one fake merchant and the production payment routes/component. Its authentication is a private QA access code, not production merchant authentication. It is not a replacement for full production onboarding QA.
- Credentials and QA access codes are not committed.

## Observed real-provider results

| Scenario | Observed result |
| --- | --- |
| Cancel PayPal checkout before approval | UI reports cancellation; zero captures |
| Retry that checkout | Same order `1AG54563RM941511B` |
| Approve and capture USD 19 | Capture `32U71351569685743`, intent fulfilled |
| Repeat capture request | HTTP 200, same transaction ID, no second capture |
| Leave renewal approval and resume with a new browser request key | Same subscription `I-0XAU6RWAKEVE`, no duplicate PayPal subscription |
| Approve USD 19 monthly renewal | PayPal ACTIVE, first payment succeeded, next billing `2027-01-03T10:00:00Z` |
| First subscription payment | Sale `42L78319CL739200E` fulfilled from a verified webhook |
| Suspend subscription | PayPal and Chatvice report SUSPENDED |
| Cancel from Chatvice | PayPal and Chatvice report CANCELLED |
| Start setup after cancellation | New subscription `I-4F93K7X8GDM2` created successfully |
| Capture an unapproved separate order | HTTP 409 `PAYMENT_NOT_APPROVED` |
| Unsigned webhook | HTTP 401 `INVALID_SIGNATURE` |
| Foreign-origin renewal request | HTTP 403 `ORIGIN_REQUIRED` |
| E2Pay request | HTTP 503 `PAYMENT_UNAVAILABLE` |

Signed webhook receipts returned HTTP 200 for:

- `PAYMENT.CAPTURE.COMPLETED`: `WH-3LR49612336486457-31011526YN314591X`; provider redelivery observed, attempts 2, still one order capture.
- `PAYMENT.SALE.COMPLETED`: `WH-67788614LC187153V-6A904491MY425630L`.
- `BILLING.SUBSCRIPTION.ACTIVATED`: `WH-6CU14808U4870532M-9D149411834327900`.
- `BILLING.SUBSCRIPTION.SUSPENDED`: `WH-8H633357H7936820M-03L56369GR388593B`.
- `BILLING.SUBSCRIPTION.CANCELLED`: `WH-08R44983171667445-2SD711986D232580U`.

The two successful sandbox payments produced exactly two sandbox captures. Live journal rows and receipt rows remained zero. The fixture's paid-period end and conversation balance were unchanged. No sandbox grant reached production.

## Defect found by real sandbox testing

PayPal GET returned `APPROVAL_PENDING` for `I-4F93K7X8GDM2`, while its cancel operation returned HTTP 404 `RESOURCE_NOT_FOUND` / `INVALID_RESOURCE_ID`. The existing app exposed this as a generic HTTP 502 cancellation failure.

The fix hides the cancellation button while approval is pending and returns HTTP 409 `SUBSCRIPTION_APPROVAL_PENDING` with an explicit explanation if the endpoint is called directly. The reservation remains intact because the existing approval link can still be used. Active and suspended subscriptions remain cancellable. Provider error text is surfaced in the billing UI rather than discarded.

Regression coverage checks that both sandbox and live configurations avoid calling PayPal cancel for an unapproved agreement, preserve its reservation, and still cancel after activation. Desktop and mobile cases cover pending approval and active cancellation separately.

Validation: 27/27 payment integration tests and 40/40 browser scenarios passed (1280px and 390px). The three sandbox guard tests and an isolated PostgreSQL startup smoke passed. The production build passed using `node --import tsx script/build.ts`; invoking the tsx CLI directly is blocked by this executor's Unix-socket restriction. TypeScript reports the same 264 pre-existing diagnostics, with no added diagnostic identities after normalizing source paths and line shifts.

## Limits and remaining acceptance

- Monthly scheduling was inspected; no elapsed-month renewal was claimed.
- A bank decline and repeated automatic payment failure were not induced. Unapproved captures, provider suspension, signature failure, and cancellation were tested separately.
- Sandbox fulfilment deliberately does not grant live entitlement or send receipts. Live receipt delivery and one real live purchase remain separate acceptance steps.
- E2Pay remains disabled. Annual pricing and bespoke invoice amount units remain unconfirmed.
- The second test subscription remains unapproved and cannot automatically charge until the buyer approves it. The first approved test subscription was cancelled.
- QA source files belong on the QA branch only. Production receives the payment fix, its regression tests, and this report.
