export enum ConversationMessageRole {
  USER = 'USER',
  ASSISTANT = 'ASSISTANT',
  SYSTEM = 'SYSTEM',
  TOOL = 'TOOL',
}

export type CitationSourceType =
  | 'CURRENT_INVESTIGATION'
  | 'LIVE_TELEMETRY'
  | 'HISTORICAL_MEMORY'
  | 'ENGINEERING_KNOWLEDGE'
  | 'INCIDENT_RECORD'
  | 'CONFIRMED_FEEDBACK';

export interface ConversationSourceCitation {
  sourceType: CitationSourceType;
  referenceId: string;
  label: string;
  timestamp?: string | null;
  verificationStatus?: string;
}

export type ChatbotToolName =
  | 'get_active_incidents'
  | 'get_incident_details'
  | 'query_prometheus_metrics'
  | 'query_loki_logs'
  | 'recall_historical_incidents'
  | 'get_investigation_status'
  | 'get_service_health'
  | 'get_verified_resolution_history';

export type ToolEvidenceCategory =
  | 'LIVE_INFRASTRUCTURE'
  | 'HISTORICAL_MEMORY'
  | 'CONFIRMED_FEEDBACK';

export interface ToolExecutionRecord {
  toolName: ChatbotToolName;
  arguments: Record<string, unknown>;
  status: 'succeeded' | 'failed' | 'unauthorized' | 'validation_error';
  durationMs: number;
  evidenceCategory: ToolEvidenceCategory;
  summary: string;
  data?: unknown;
  error?: string;
}

export interface EpistemicResponseBreakdown {
  liveInfrastructureEvidence: string[];
  retrievedHistoricalMemory: string[];
  llmInterpretation: string;
  confirmedEngineerFeedback: string[];
}

export interface Conversation {
  id: string;
  tenantId: string;
  userId: string | null;
  incidentId: string | null;
  activeInvestigationId: string | null;
  activeService: string | null;
  title: string;
  summary: string | null;
  summarizedMessageCount: number;
  createdBy: string | null;
  lastMessageAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ConversationMessage {
  id: string;
  conversationId: string;
  incidentId: string | null;
  investigationId: string | null;
  role: ConversationMessageRole;
  content: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface ChatTurnResult {
  conversation: Conversation;
  userMessage: ConversationMessage;
  assistantMessage: ConversationMessage;
  sources: ConversationSourceCitation[];
  toolExecutions: ToolExecutionRecord[];
  epistemicBreakdown: EpistemicResponseBreakdown;
  memoryRetained: boolean;
  retentionReason?: string;
  degradedSources: string[];
}
