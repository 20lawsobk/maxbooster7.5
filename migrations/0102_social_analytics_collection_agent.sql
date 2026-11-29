BEGIN;

CREATE TABLE IF NOT EXISTS social_analytics_preferences (
  user_id varchar PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  collection_enabled boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS social_analytics_sources (
  id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform text NOT NULL,
  account_hash varchar(64) NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN (
      'pending', 'queued', 'not_supported', 'policy_blocked',
      'authorization_required', 'rate_limited', 'temporary_failure',
      'collected', 'collected_no_metrics'
    )),
  last_attempt_at timestamptz,
  last_success_at timestamptz,
  next_collection_at timestamptz,
  next_allowed_at timestamptz,
  failure_count integer NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
  last_failure_code text,
  policy_version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT social_analytics_sources_account_unique
    UNIQUE (user_id, platform, account_hash)
);

CREATE INDEX IF NOT EXISTS social_analytics_sources_due_idx
  ON social_analytics_sources (user_id, next_collection_at);

CREATE TABLE IF NOT EXISTS social_analytics_snapshots (
  id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform text NOT NULL,
  account_hash varchar(64) NOT NULL,
  bucket_start timestamptz NOT NULL,
  captured_at timestamptz NOT NULL DEFAULT now(),
  source_type text NOT NULL DEFAULT 'official_api'
    CHECK (source_type IN ('official_api')),
  metrics jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(metrics) = 'object'),
  policy_version integer NOT NULL DEFAULT 1,
  expires_at timestamptz NOT NULL
    CHECK (
      expires_at > captured_at
      AND expires_at <= captured_at + interval '30 days'
    ),
  CONSTRAINT social_analytics_snapshots_bucket_unique
    UNIQUE (user_id, platform, account_hash, bucket_start)
);

CREATE INDEX IF NOT EXISTS social_analytics_snapshots_history_idx
  ON social_analytics_snapshots (user_id, platform, captured_at DESC);
CREATE INDEX IF NOT EXISTS social_analytics_snapshots_expiry_idx
  ON social_analytics_snapshots (expires_at);

COMMIT;
