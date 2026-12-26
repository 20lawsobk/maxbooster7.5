-- Workspace sign-on, SCIM, approvals, bulk scheduling and royalty imports.
-- Additive apart from relaxing NOT NULL on approval_steps.approver_id (role
-- and administrator steps have no single approver). Safe to run more than once.
-- Apply before deploying the code.

ALTER TABLE sso_configs
  ADD COLUMN IF NOT EXISTS verified_domains text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS domain_verification_token text,
  ADD COLUMN IF NOT EXISTS auto_join boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS scim_token_hash text,
  ADD COLUMN IF NOT EXISTS last_sync_at timestamp,
  ADD COLUMN IF NOT EXISTS updated_at timestamp DEFAULT now();

CREATE TABLE IF NOT EXISTS workspace_scim_users (
  id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id varchar NOT NULL,
  user_name text NOT NULL,
  external_id text,
  given_name text,
  family_name text,
  active boolean NOT NULL DEFAULT true,
  user_id varchar,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT workspace_scim_users_name_unique UNIQUE (workspace_id, user_name)
);

ALTER TABLE approval_workflows
  ADD COLUMN IF NOT EXISTS description text,
  ADD COLUMN IF NOT EXISTS escalation_policy jsonb,
  ADD COLUMN IF NOT EXISTS created_by varchar,
  ADD COLUMN IF NOT EXISTS updated_at timestamp DEFAULT now();

ALTER TABLE approval_requests
  ADD COLUMN IF NOT EXISTS workflow_id varchar,
  ADD COLUMN IF NOT EXISTS current_step integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS total_steps integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS metadata jsonb,
  ADD COLUMN IF NOT EXISTS due_at timestamp,
  ADD COLUMN IF NOT EXISTS escalated_at timestamp,
  ADD COLUMN IF NOT EXISTS escalated_to varchar,
  ADD COLUMN IF NOT EXISTS completed_at timestamp,
  ADD COLUMN IF NOT EXISTS updated_at timestamp DEFAULT now();
CREATE INDEX IF NOT EXISTS approval_requests_workspace_status_idx
  ON approval_requests (workspace_id, status, created_at);

ALTER TABLE approval_steps ALTER COLUMN approver_id DROP NOT NULL;
ALTER TABLE approval_steps
  ADD COLUMN IF NOT EXISTS name text,
  ADD COLUMN IF NOT EXISTS approver_type text NOT NULL DEFAULT 'user',
  ADD COLUMN IF NOT EXISTS approver_role_id varchar,
  ADD COLUMN IF NOT EXISTS required boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS timeout_hours integer,
  ADD COLUMN IF NOT EXISTS decided_by varchar;
CREATE INDEX IF NOT EXISTS approval_steps_request_order_idx
  ON approval_steps (request_id, step_order);

ALTER TABLE posts
  ADD COLUMN IF NOT EXISTS batch_id varchar,
  ADD COLUMN IF NOT EXISTS social_account_id varchar;
CREATE INDEX IF NOT EXISTS posts_batch_id_idx ON posts (batch_id);

CREATE TABLE IF NOT EXISTS royalty_imports (
  id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id varchar NOT NULL,
  filename text NOT NULL,
  file_hash text NOT NULL,
  storage_key text,
  mapping jsonb NOT NULL,
  status text NOT NULL DEFAULT 'queued',
  rows_total integer NOT NULL DEFAULT 0,
  rows_imported integer NOT NULL DEFAULT 0,
  rows_rejected integer NOT NULL DEFAULT 0,
  errors jsonb NOT NULL DEFAULT '[]',
  created_at timestamp NOT NULL DEFAULT now(),
  completed_at timestamp,
  CONSTRAINT royalty_imports_user_file_unique UNIQUE (user_id, file_hash)
);

-- Statements a user brings from another distributor. Kept apart from
-- revenue_events so an uploaded file can never become a payable balance.
CREATE TABLE IF NOT EXISTS royalty_import_rows (
  import_id varchar NOT NULL
    CONSTRAINT royalty_import_rows_import_id_royalty_imports_id_fk REFERENCES royalty_imports(id) ON DELETE CASCADE,
  row_number integer NOT NULL,
  user_id varchar NOT NULL,
  source text NOT NULL,
  amount numeric(18,6) NOT NULL,
  currency text NOT NULL,
  occurred_at timestamp NOT NULL,
  title text,
  isrc text,
  territory text,
  units bigint,
  CONSTRAINT royalty_import_rows_import_id_row_number_pk PRIMARY KEY (import_id, row_number)
);
CREATE INDEX IF NOT EXISTS royalty_import_rows_user_date_idx
  ON royalty_import_rows (user_id, occurred_at);
