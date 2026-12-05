# Universal inbound MIME routing
Baseline: live Mail c7e59d1e86244e55326ebdf2a5df0edc342d1000.
The prior raw ingress was restricted to hello@chatvice.app; new mailboxes used a second SMTP relay.
This patch permits raw delivery to a single verified, enabled mailbox or alias in a configured domain, preserving provisioning proof, tenant isolation, attachment storage and authenticated transport.

## Release gates
1. Run direct/legacy routing unit tests and disposable PostgreSQL onboarding integration; do not run integration tests against production.
2. Deploy backend first, retaining legacy Worker behavior. Confirm old hello mail and new mailbox signup.
3. Verify Cloudflare exact-address rules and catch-all point to the intended Worker; preserve existing external rules until checked. Enable CHATVICE_MAIL_ROUTER_RAW_UNIVERSAL=true in Worker deployment only after backend verification. Review Worker plan limits for raw MIME size and buffering.
4. Send real independent plain-text and HTML OTP-style messages to existing and newly registered accounts from multiple providers; inspect actual inbox storage, not merely SMTP acceptance or webhook HTTP status. Test unknown/disabled addresses, aliases, attachment bytes, repeat delivery and temporary failures. Keep secrets and OTP values out of logs.
5. Monitor raw accepted/setup verified, 404 unknown recipient and transient failures. If necessary roll back the Worker flag to false before rolling back backend. Do not forward a possibly committed raw delivery into Resend: the different source-event identity could duplicate delivery.

Cloudflare Email Workers propagate an exception for temporary SMTP failure; the original sending server is responsible for retrying. A permanent rejection is reserved for known invalid recipients or policy violations. A durable encrypted ingress spool and independent scheduled canaries remain a future reliability enhancement; this patch does not guarantee delivery during a sender outage or sender-side rejection.
