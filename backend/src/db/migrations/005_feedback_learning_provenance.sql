-- OpsMemory Engineer Feedback Provenance, Correction History & Deduplication Migration

ALTER TABLE engineering_feedback
  ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default',
  ADD COLUMN IF NOT EXISTS root_cause_decision TEXT NOT NULL DEFAULT 'CONFIRMED',
  ADD COLUMN IF NOT EXISTS proposed_root_cause TEXT,
  ADD COLUMN IF NOT EXISTS additional_observations JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS memory_idempotency_key TEXT,
  ADD COLUMN IF NOT EXISTS memory_status TEXT NOT NULL DEFAULT 'PENDING',
  ADD COLUMN IF NOT EXISTS corrected_at TIMESTAMPTZ;

ALTER TABLE engineering_feedback
  DROP CONSTRAINT IF EXISTS engineering_feedback_root_cause_decision_check,
  DROP CONSTRAINT IF EXISTS engineering_feedback_memory_status_check;

ALTER TABLE engineering_feedback
  ADD CONSTRAINT engineering_feedback_root_cause_decision_check CHECK (
    root_cause_decision IN ('CONFIRMED', 'REJECTED', 'CORRECTED')
  ),
  ADD CONSTRAINT engineering_feedback_memory_status_check CHECK (
    memory_status IN ('PENDING', 'RETAINED', 'DUPLICATE_SKIPPED', 'DEGRADED')
  );

CREATE INDEX IF NOT EXISTS idx_engineering_feedback_idempotency
  ON engineering_feedback (tenant_id, memory_idempotency_key)
  WHERE memory_idempotency_key IS NOT NULL;

ALTER TABLE incident_history
  DROP CONSTRAINT IF EXISTS incident_history_event_type_check;

ALTER TABLE incident_history
  ADD CONSTRAINT incident_history_event_type_check CHECK (
    event_type IN (
      'CREATED',
      'DUPLICATE_ALERT_RECEIVED',
      'STATUS_CHANGED',
      'RESOLVED_BY_ALERT',
      'FEEDBACK_RECORDED',
      'ROOT_CAUSE_CORRECTED'
    )
  );
