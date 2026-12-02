# PayPal renewal follow-up — 3 December 2026

Renewal status now follows PayPal's authoritative subscription state, independently of the previous payment provider. An approved renewal with a future first charge no longer appears pending solely because its previous payment used QRIS. Suspended or unavailable renewals are never advertised as active.

Unapproved subscriptions can be discovered after returning to Billing, resumed through a validated PayPal approval link, or cancelled. Setup retries with a new browser idempotency key reuse the merchant's reserved intent and original price, avoiding duplicate subscriptions. Unbound setups older than their recovery window require reconciliation instead of blindly creating another agreement. Cancellation refreshes both billing and renewal status and uses a new setup request key for any later enrollment. Free plans do not offer paid automatic renewal.

Validation:

- 27 payment integration tests passed on an isolated PostgreSQL 18.3 database with synthetic provider responses. Coverage includes resumed setup after a provider error and reload, live/sandbox separation, stable provider request IDs, future first charge, cancellation preserving paid time, concurrent duplicate sale webhooks, and delayed activation events after suspension or cancellation.
- 38 browser scenarios passed at 1280px and 390px using real application components and synthetic APIs. All external payment traffic was mocked.
- 11 legacy payment-route and 5 release-preflight tests passed.
- Production bundle built successfully.
- TypeScript reports the same 264 diagnostics as parent 0625ac99; normalized baseline comparison found no new or removed diagnostics. No diagnostics originate in the changed renewal code.

Live configuration was verified separately: PayPal is enabled in live mode, subscriptions are enabled, and the live webhook tracks capture/sale completion plus activation, cancellation, expiry and suspension. E2Pay remains disabled and deferred at the owner's request. Receipt delivery and annual pricing configuration are unchanged.

No real charge, payer approval, or real-provider sandbox purchase was executed by these automated tests. A payer-approved live checkout and subsequent provider webhook remain the final real-transaction acceptance check. Platform enablement does not enroll existing merchants without their approval in PayPal.
