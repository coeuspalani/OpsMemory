-- OpsMemory Initial Schema
-- Stores incidents, AI investigations, conversational SRE records, and engineering feedback.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TABLE IF NOT EXISTS incidents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  external_id TEXT UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('SEV1', 'SEV2', 'SEV3', 'SEV4')),
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'INVESTIGATING', 'MITIGATED', 'RESOLVED', 'CLOSED')),
  source TEXT NOT NULL CHECK (source IN ('ALERTMANAGER', 'GRAFANA', 'PROMETHEUS', 'MANUAL', 'API')),
  service_name TEXT NOT NULL,
  environment TEXT NOT NULL,
  labels JSONB NOT NULL DEFAULT '{}'::jsonb,
  started_at TIMESTAMPTZ NOT NULL,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_incidents_status ON incidents (status);
CREATE INDEX IF NOT EXISTS idx_incidents_severity ON incidents (severity);
CREATE INDEX IF NOT EXISTS idx_incidents_service_env ON incidents (service_name, environment);
CREATE INDEX IF NOT EXISTS idx_incidents_started_at ON incidents (started_at DESC);

CREATE TRIGGER trg_incidents_updated_at
  BEFORE UPDATE ON incidents
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS investigations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id UUID NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED')),
  trigger_source TEXT NOT NULL CHECK (trigger_source IN ('AUTO', 'CHAT', 'MANUAL')),
  hypothesis TEXT,
  root_cause_summary TEXT,
  confidence_score DOUBLE PRECISION CHECK (confidence_score >= 0 AND confidence_score <= 1),
  recommended_actions JSONB NOT NULL DEFAULT '[]'::jsonb,
  memory_references JSONB NOT NULL DEFAULT '[]'::jsonb,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_investigations_incident_id ON investigations (incident_id);
CREATE INDEX IF NOT EXISTS idx_investigations_status ON investigations (status);

CREATE TRIGGER trg_investigations_updated_at
  BEFORE UPDATE ON investigations
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS investigation_steps (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  investigation_id UUID NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
  step_type TEXT NOT NULL CHECK (
    step_type IN ('MEMORY_RECALL', 'METRICS_QUERY', 'LOG_QUERY', 'ROOT_CAUSE_SYNTHESIS', 'RECOMMENDATION')
  ),
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'IN_PROGRESS', 'SUCCEEDED', 'FAILED', 'SKIPPED')),
  summary TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_message TEXT,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_investigation_steps_investigation_id
  ON investigation_steps (investigation_id, created_at ASC);

CREATE TABLE IF NOT EXISTS conversations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id UUID REFERENCES incidents(id) ON DELETE SET NULL,
  active_investigation_id UUID REFERENCES investigations(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_conversations_incident_id ON conversations (incident_id);

CREATE TRIGGER trg_conversations_updated_at
  BEFORE UPDATE ON conversations
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS conversation_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  investigation_id UUID REFERENCES investigations(id) ON DELETE SET NULL,
  role TEXT NOT NULL CHECK (role IN ('USER', 'ASSISTANT', 'SYSTEM', 'TOOL')),
  content TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_conversation_messages_conversation_id
  ON conversation_messages (conversation_id, created_at ASC);

CREATE TABLE IF NOT EXISTS engineering_feedback (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id UUID NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  investigation_id UUID NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
  verdict TEXT NOT NULL CHECK (verdict IN ('VERIFIED_ACCURATE', 'PARTIALLY_ACCURATE', 'INACCURATE')),
  verified_root_cause TEXT,
  resolution_notes TEXT NOT NULL,
  submitted_by TEXT NOT NULL,
  synced_to_memory BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_engineering_feedback_investigation_id
  ON engineering_feedback (investigation_id);
CREATE INDEX IF NOT EXISTS idx_engineering_feedback_synced
  ON engineering_feedback (synced_to_memory);

CREATE TRIGGER trg_engineering_feedback_updated_at
  BEFORE UPDATE ON engineering_feedback
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();
