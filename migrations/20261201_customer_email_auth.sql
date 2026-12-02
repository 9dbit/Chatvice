-- Reviewed additive customer authentication migration. Run before enabling email auth.
-- Historical profile email is deliberately NOT promoted to a verified identity.
BEGIN;
ALTER TABLE customers ALTER COLUMN phone_number DROP NOT NULL;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS auth_version integer NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS customer_email_identities (
  customer_id varchar(32) PRIMARY KEY REFERENCES customers(id),
  email text NOT NULL UNIQUE CHECK (email = lower(btrim(email))),
  verified_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS customer_auth_challenges (
  id uuid PRIMARY KEY,
  purpose text NOT NULL CHECK (purpose IN ('login','signup','pin_reset','link_email')),
  email text NOT NULL,
  customer_id varchar(32) REFERENCES customers(id),
  auth_version integer,
  code_hash text NOT NULL,
  eligible boolean NOT NULL DEFAULT false,
  attempts integer NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL,
  delivered_at timestamptz,
  consumed_at timestamptz,
  grant_hash text,
  grant_expires_at timestamptz,
  grant_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS customer_auth_challenges_email_idx ON customer_auth_challenges(email,purpose,created_at);
CREATE INDEX IF NOT EXISTS customer_auth_challenges_expiry_idx ON customer_auth_challenges(expires_at);
CREATE TABLE IF NOT EXISTS customer_auth_limits (
  key_hash text NOT NULL,
  window_start timestamptz NOT NULL,
  attempts integer NOT NULL,
  PRIMARY KEY(key_hash,window_start)
);
COMMIT;
