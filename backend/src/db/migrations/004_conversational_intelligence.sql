-- OpsMemory Conversational Intelligence & Persistent Session Memory Migration

ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default',
  ADD COLUMN IF NOT EXISTS user_id TEXT,
  ADD COLUMN IF NOT EXISTS active_service TEXT,
  ADD COLUMN IF NOT EXISTS summary TEXT,
  ADD COLUMN IF NOT EXISTS summarized_message_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_message_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_conversations_tenant_user
  ON conversations (tenant_id, user_id, updated_at DESC);

ALTER TABLE conversation_messages
  ADD COLUMN IF NOT EXISTS incident_id UUID REFERENCES incidents(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_conversation_messages_incident_id
  ON conversation_messages (incident_id);
