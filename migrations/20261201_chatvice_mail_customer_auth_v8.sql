-- Additive, isolated Mail-only transactional customer authentication delivery.
-- No OTP or recipient is stored in plaintext. Existing mail/accounts are untouched.
BEGIN;

CREATE TABLE mail_customer_auth_nonces (
  nonce uuid PRIMARY KEY,
  expires_at timestamptz NOT NULL
);
CREATE INDEX mail_customer_auth_nonces_expiry_idx ON mail_customer_auth_nonces(expires_at);

CREATE TABLE mail_customer_auth_deliveries (
  id uuid PRIMARY KEY,
  idempotency_key uuid NOT NULL UNIQUE,
  tenant_id varchar(32) NOT NULL REFERENCES merchants(id),
  payload_digest char(64) NOT NULL CHECK (payload_digest ~ '^[0-9a-f]{64}$'),
  recipient_key char(64) NOT NULL CHECK (recipient_key ~ '^[0-9a-f]{64}$'),
  encrypted_payload text,
  expires_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sending','sent','failed','expired')),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lock_acquired_at timestamptz,
  claim_token uuid,
  provider_message_id text,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at),
  CHECK ((status IN ('queued','sending') AND encrypted_payload IS NOT NULL) OR
         (status IN ('sent','failed','expired') AND encrypted_payload IS NULL))
);
CREATE INDEX mail_customer_auth_queue_idx ON mail_customer_auth_deliveries(next_attempt_at,created_at)
  WHERE status IN ('queued','sending');
CREATE INDEX mail_customer_auth_recipient_idx ON mail_customer_auth_deliveries(recipient_key,created_at DESC);

COMMIT;
