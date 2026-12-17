-- OpsMemory Incident Ingestion & Lifecycle Migration
-- Aligns incident lifecycle statuses, stores alert fingerprints, alert names,
-- annotations, duplicate occurrence tracking, and chronological status history.

ALTER TABLE incidents
  DROP CONSTRAINT IF EXISTS incidents_status_check;

UPDATE incidents
SET status = 'RESOLVED'
WHERE status IN ('MITIGATED', 'CLOSED');

ALTER TABLE incidents
  ADD CONSTRAINT incidents_status_check CHECK (
    status IN (
      'OPEN',
      'INVESTIGATING',
      'ANALYSIS_COMPLETED',
      'AWAITING_ENGINEER_FEEDBACK',
      'RESOLVED'
    )
  );

ALTER TABLE incidents
  ADD COLUMN IF NOT EXISTS incident_code TEXT,
  ADD COLUMN IF NOT EXISTS alert_name TEXT NOT NULL DEFAULT 'UnknownAlert',
  ADD COLUMN IF NOT EXISTS fingerprint TEXT,
  ADD COLUMN IF NOT EXISTS annotations JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS occurrence_count INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

UPDATE incidents
SET
  incident_code = COALESCE(incident_code, 'INC-' || UPPER(SUBSTRING(REPLACE(id::text, '-', ''), 1, 10))),
  fingerprint = COALESCE(fingerprint, external_id, id::text)
WHERE incident_code IS NULL OR fingerprint IS NULL;

ALTER TABLE incidents
  ALTER COLUMN incident_code SET NOT NULL,
  ALTER COLUMN fingerprint SET NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_incidents_incident_code
  ON incidents (incident_code);

-- Enforces duplicate alert suppression for unresolved incidents with the same fingerprint
-- while allowing a fresh incident if the condition recurs after resolution.
CREATE UNIQUE INDEX IF NOT EXISTS uq_incidents_active_fingerprint
  ON incidents (fingerprint)
  WHERE status <> 'RESOLVED';

CREATE INDEX IF NOT EXISTS idx_incidents_fingerprint
  ON incidents (fingerprint);

CREATE INDEX IF NOT EXISTS idx_incidents_alert_name
  ON incidents (alert_name);

CREATE TABLE IF NOT EXISTS incident_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id UUID NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL CHECK (
    event_type IN (
      'CREATED',
      'DUPLICATE_ALERT_RECEIVED',
      'STATUS_CHANGED',
      'RESOLVED_BY_ALERT'
    )
  ),
  from_status TEXT,
  to_status TEXT,
  message TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_incident_history_incident_id
  ON incident_history (incident_id, created_at ASC);
