-- OpsMemory Developer Diagnostics Telemetry Tables

CREATE TABLE IF NOT EXISTS agent_executions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_name TEXT NOT NULL,
  operation TEXT NOT NULL,
  input_reference TEXT NOT NULL,
  output_status TEXT NOT NULL CHECK (output_status IN ('SUCCEEDED', 'DEGRADED', 'FAILED')),
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ NOT NULL,
  duration_ms INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  incident_id UUID,
  investigation_id UUID,
  conversation_id UUID,
  error_code TEXT,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_agent_executions_request_id ON agent_executions (request_id);
CREATE INDEX IF NOT EXISTS idx_agent_executions_incident_id ON agent_executions (incident_id);
CREATE INDEX IF NOT EXISTS idx_agent_executions_investigation_id ON agent_executions (investigation_id);
CREATE INDEX IF NOT EXISTS idx_agent_executions_conversation_id ON agent_executions (conversation_id);
CREATE INDEX IF NOT EXISTS idx_agent_executions_created_at ON agent_executions (created_at DESC);

CREATE TABLE IF NOT EXISTS external_api_calls (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider TEXT NOT NULL CHECK (provider IN ('groq', 'hindsight', 'prometheus', 'loki', 'postgresql')),
  operation TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ok', 'timeout', 'error')),
  http_status INTEGER,
  duration_ms INTEGER NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 1,
  timed_out BOOLEAN NOT NULL DEFAULT FALSE,
  request_id TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  incident_id UUID,
  investigation_id UUID,
  conversation_id UUID,
  error_code TEXT,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_external_api_calls_provider ON external_api_calls (provider, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_external_api_calls_request_id ON external_api_calls (request_id);
CREATE INDEX IF NOT EXISTS idx_external_api_calls_incident_id ON external_api_calls (incident_id);
CREATE INDEX IF NOT EXISTS idx_external_api_calls_investigation_id ON external_api_calls (investigation_id);
CREATE INDEX IF NOT EXISTS idx_external_api_calls_conversation_id ON external_api_calls (conversation_id);

CREATE TABLE IF NOT EXISTS application_errors (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  level TEXT NOT NULL CHECK (level IN ('warn', 'error')),
  component TEXT NOT NULL,
  message TEXT NOT NULL,
  error_code TEXT,
  request_id TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  incident_id UUID,
  investigation_id UUID,
  conversation_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_application_errors_request_id ON application_errors (request_id);
CREATE INDEX IF NOT EXISTS idx_application_errors_incident_id ON application_errors (incident_id);
CREATE INDEX IF NOT EXISTS idx_application_errors_investigation_id ON application_errors (investigation_id);
CREATE INDEX IF NOT EXISTS idx_application_errors_conversation_id ON application_errors (conversation_id);
CREATE INDEX IF NOT EXISTS idx_application_errors_created_at ON application_errors (created_at DESC);
