ALTER TABLE event_definitions
  ADD COLUMN IF NOT EXISTS retention_days INT NOT NULL DEFAULT 7;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'event_definitions'::regclass AND conname = 'event_definitions_retention_days_check'
  ) THEN
    ALTER TABLE event_definitions ADD CONSTRAINT event_definitions_retention_days_check CHECK (retention_days >= 1);
  END IF;
END;
$$;

ALTER TABLE event_instances
  DROP CONSTRAINT IF EXISTS event_instances_parent_id_fkey,
  DROP CONSTRAINT IF EXISTS event_instances_replayed_from_event_id_fkey;

ALTER TABLE event_instances
  ADD CONSTRAINT event_instances_parent_id_fkey
    FOREIGN KEY (parent_id) REFERENCES event_instances(id) ON DELETE SET NULL,
  ADD CONSTRAINT event_instances_replayed_from_event_id_fkey
    FOREIGN KEY (replayed_from_event_id) REFERENCES event_instances(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_event_instances_event_received ON event_instances (event_id, received_at ASC);
