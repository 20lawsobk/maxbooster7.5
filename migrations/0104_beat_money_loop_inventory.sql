ALTER TABLE beat_money_loop_state
  ADD COLUMN IF NOT EXISTS initial_inventory_started_at timestamp,
  ADD COLUMN IF NOT EXISTS initial_inventory_completed_at timestamp;
