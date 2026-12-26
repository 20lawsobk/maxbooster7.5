-- Columns that the workspace and status page services already read and write.
-- Every column is optional, so existing rows and older application versions keep
-- working. Safe to run more than once. Apply before deploying the code.

ALTER TABLE workspace_roles
  ADD COLUMN IF NOT EXISTS description text,
  ADD COLUMN IF NOT EXISTS priority integer;

ALTER TABLE workspace_invitations
  ADD COLUMN IF NOT EXISTS message text;

ALTER TABLE status_page_services
  ADD COLUMN IF NOT EXISTS updated_at timestamp DEFAULT now();

ALTER TABLE status_page_incidents
  ADD COLUMN IF NOT EXISTS impact text DEFAULT 'minor',
  ADD COLUMN IF NOT EXISTS message text,
  ADD COLUMN IF NOT EXISTS is_scheduled boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS scheduled_for timestamp,
  ADD COLUMN IF NOT EXISTS scheduled_until timestamp,
  ADD COLUMN IF NOT EXISTS created_by varchar;

ALTER TABLE status_page_incident_services
  ADD COLUMN IF NOT EXISTS service_id varchar;

ALTER TABLE status_page_incident_updates
  ADD COLUMN IF NOT EXISTS created_by varchar;

ALTER TABLE status_page_subscribers
  ADD COLUMN IF NOT EXISTS user_id varchar,
  ADD COLUMN IF NOT EXISTS notify_incidents boolean DEFAULT true,
  ADD COLUMN IF NOT EXISTS notify_maintenance boolean DEFAULT true,
  ADD COLUMN IF NOT EXISTS verification_token text,
  ADD COLUMN IF NOT EXISTS unsubscribe_token text,
  ADD COLUMN IF NOT EXISTS verified_at timestamp;

ALTER TABLE status_page_uptime_metrics
  ADD COLUMN IF NOT EXISTS total_checks integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS successful_checks integer DEFAULT 0;
