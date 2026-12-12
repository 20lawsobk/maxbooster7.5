BEGIN;

-- First-party ad touchpoints. Every row comes from this app's own signed
-- tracking routes; no third-party pixel or analytics vendor writes here.
CREATE TABLE IF NOT EXISTS ad_touchpoints (
  id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  campaign_id varchar,
  creative_id varchar,
  platform text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('impression', 'click', 'conversion')),
  visitor_id varchar(64) NOT NULL,
  dedupe_key varchar(128) NOT NULL,
  value real NOT NULL DEFAULT 0 CHECK (value >= 0),
  metadata jsonb,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ad_touchpoints_dedupe_unique UNIQUE (dedupe_key)
);

CREATE INDEX IF NOT EXISTS ad_touchpoints_user_time_idx
  ON ad_touchpoints (user_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS ad_touchpoints_visitor_time_idx
  ON ad_touchpoints (visitor_id, occurred_at);
CREATE INDEX IF NOT EXISTS ad_touchpoints_campaign_kind_idx
  ON ad_touchpoints (campaign_id, kind);

-- Experiment registry. Results are computed from measured delivery; the
-- stored row is the decision record and its audit trail.
CREATE TABLE IF NOT EXISTS ad_experiments (
  id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  campaign_id varchar NOT NULL,
  name text NOT NULL,
  status text NOT NULL DEFAULT 'running'
    CHECK (status IN ('running', 'completed', 'stopped')),
  metric text NOT NULL DEFAULT 'click_rate'
    CHECK (metric IN ('click_rate', 'engagement_rate', 'conversion_rate')),
  min_runtime_hours integer NOT NULL DEFAULT 24 CHECK (min_runtime_hours >= 0),
  min_sample_size integer NOT NULL DEFAULT 100 CHECK (min_sample_size > 0),
  minimum_detectable_effect real NOT NULL DEFAULT 0.01
    CHECK (minimum_detectable_effect > 0 AND minimum_detectable_effect < 1),
  winner_creative_id varchar,
  result jsonb,
  started_at timestamptz NOT NULL DEFAULT now(),
  concluded_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ad_experiments_user_status_idx
  ON ad_experiments (user_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS ad_experiments_campaign_idx
  ON ad_experiments (campaign_id);

-- One delivery per creative/profile. The unique key makes a retry or a second
-- worker conflict instead of publishing the same creative twice.
ALTER TABLE ad_delivery_logs
  ADD COLUMN IF NOT EXISTS delivery_key varchar(200);
CREATE UNIQUE INDEX IF NOT EXISTS ad_delivery_logs_delivery_key_unique
  ON ad_delivery_logs (delivery_key)
  WHERE delivery_key IS NOT NULL;

COMMIT;
