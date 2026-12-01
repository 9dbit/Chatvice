-- Additive payment records. Existing journals, accounts and historical orders are retained.
CREATE TABLE IF NOT EXISTS payment_intents_v2 (
  id varchar(32) PRIMARY KEY, merchant_id varchar(32) NOT NULL REFERENCES merchants(id),
  provider text NOT NULL CHECK(provider IN ('paypal','e2pay')), mode text NOT NULL CHECK(mode IN ('sandbox','live')),
  credential_version text NOT NULL, provider_order_id text, provider_merchant_id text,
  request_key text NOT NULL, currency text NOT NULL CHECK(currency IN ('USD','IDR')),
  amount_minor integer NOT NULL CHECK(amount_minor>0), amount_idr integer NOT NULL CHECK(amount_idr>0),
  snapshot jsonb NOT NULL, status text NOT NULL DEFAULT 'created', result jsonb,
  expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(merchant_id,provider,mode,request_key), UNIQUE(provider,mode,provider_order_id)
);
CREATE INDEX IF NOT EXISTS payment_intents_v2_recovery ON payment_intents_v2(provider,status,updated_at);
CREATE TABLE IF NOT EXISTS payment_provider_events_v2 (
  provider text NOT NULL, mode text NOT NULL, event_id text NOT NULL, intent_id varchar(32),
  payload_hash text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(provider,mode,event_id)
);
CREATE TABLE IF NOT EXISTS payment_captures_v2 (
  provider text NOT NULL, mode text NOT NULL, capture_id text NOT NULL, intent_id varchar(32) NOT NULL REFERENCES payment_intents_v2(id),
  transaction_id varchar(32) NOT NULL, amount_minor integer NOT NULL, currency text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(provider,mode,capture_id), UNIQUE(intent_id)
);
CREATE TABLE IF NOT EXISTS payment_receipt_outbox_v2 (
  id varchar(32) PRIMARY KEY, transaction_id varchar(32) NOT NULL UNIQUE, payload jsonb NOT NULL,
  attempts integer NOT NULL DEFAULT 0, next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz, sent_at timestamptz, last_error text, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS payment_subscriptions_v2 (
  provider text NOT NULL, mode text NOT NULL, provider_subscription_id text NOT NULL,
  merchant_id varchar(32) NOT NULL REFERENCES merchants(id), provider_plan_id text NOT NULL,
  currency text NOT NULL, amount_minor integer NOT NULL, snapshot jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending', created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(provider,mode,provider_subscription_id)
);
CREATE TABLE IF NOT EXISTS payment_legacy_gateway_bindings (
  external_order_id text PRIMARY KEY, gateway_id varchar(32) NOT NULL REFERENCES payment_gateways(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS payment_subscription_reservations_v2 (
  merchant_id varchar(32) NOT NULL REFERENCES merchants(id), mode text NOT NULL,
  intent_id varchar(32) NOT NULL REFERENCES payment_intents_v2(id),
  PRIMARY KEY(merchant_id,mode)
);
