-- OpsMemory Orchestrator Investigation State & Timeline Migration

ALTER TABLE investigations
  DROP CONSTRAINT IF EXISTS investigations_status_check;

ALTER TABLE investigations
  ADD CONSTRAINT investigations_status_check CHECK (
    status IN (
      'PENDING',
      'RUNNING',
      'AWAITING_ENGINEER_FEEDBACK',
      'COMPLETED',
      'FAILED',
      'CANCELLED'
    )
  );

ALTER TABLE investigations
  ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default',
  ADD COLUMN IF NOT EXISTS diagnostic_payload JSONB,
  ADD COLUMN IF NOT EXISTS memory_payload JSONB,
  ADD COLUMN IF NOT EXISTS rca_payload JSONB,
  ADD COLUMN IF NOT EXISTS resolution_payload JSONB,
  ADD COLUMN IF NOT EXISTS degraded_stages JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS failure_messages JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS duration_ms INTEGER;

-- Prevents duplicate concurrent investigations for the same incident
CREATE UNIQUE INDEX IF NOT EXISTS uq_investigations_active_incident
  ON investigations (incident_id)
  WHERE status IN ('PENDING', 'RUNNING');

ALTER TABLE investigation_steps
  DROP CONSTRAINT IF EXISTS investigation_steps_step_type_check,
  DROP CONSTRAINT IF EXISTS investigation_steps_status_check;

ALTER TABLE investigation_steps
  ADD COLUMN IF NOT EXISTS duration_ms INTEGER,
  ADD COLUMN IF NOT EXISTS attempt_count INTEGER NOT NULL DEFAULT 1;

ALTER TABLE investigation_steps
  ADD CONSTRAINT investigation_steps_step_type_check CHECK (
    step_type IN (
      'DIAGNOSTIC',
      'MEMORY_RECALL',
      'ROOT_CAUSE_ANALYSIS',
      'RESOLUTION_PLANNING',
      'LEARNING_RETENTION'
    )
  ),
  ADD CONSTRAINT investigation_steps_status_check CHECK (
    status IN (
      'PENDING',
      'IN_PROGRESS',
      'SUCCEEDED',
      'DEGRADED',
      'FAILED',
      'SKIPPED'
    )
  );

ALTER TABLE engineering_feedback
  ADD COLUMN IF NOT EXISTS verified_success BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS attempted_resolution TEXT,
  ADD COLUMN IF NOT EXISTS memory_degraded BOOLEAN NOT NULL DEFAULT FALSE;
