-- Key/value settings used by server/services/acmeClient.ts for the ACME account
-- key and the key that encrypts storefront certificate private keys.
--
-- Migration 0000 created an unrelated platform_settings table (fee percent and
-- currency) that no code reads. Both shapes are handled, and no row is removed:
-- losing these values would make stored certificate keys undecryptable.
CREATE TABLE IF NOT EXISTS platform_settings (
  key text PRIMARY KEY,
  value text NOT NULL,
  description text,
  created_at timestamp DEFAULT now()
);

ALTER TABLE platform_settings
  ADD COLUMN IF NOT EXISTS key text,
  ADD COLUMN IF NOT EXISTS value text,
  ADD COLUMN IF NOT EXISTS description text,
  ADD COLUMN IF NOT EXISTS created_at timestamp DEFAULT now();

-- ON CONFLICT (key) needs a unique index when the table predates this migration.
CREATE UNIQUE INDEX IF NOT EXISTS platform_settings_key_unique
  ON platform_settings (key);
