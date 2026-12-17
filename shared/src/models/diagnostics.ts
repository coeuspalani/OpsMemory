export type ExternalProvider =
  | 'groq'
  | 'hindsight'
  | 'prometheus'
  | 'loki'
  | 'postgresql';

export type AgentOutputStatus = 'SUCCEEDED' | 'DEGRADED' | 'FAILED';

export interface AgentExecutionRecord {
  id: string;
  agentName: string;
  operation: string;
  inputReference: string;
  outputStatus: AgentOutputStatus;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  requestId: string;
  traceId: string;
  incidentId: string | null;
  investigationId: string | null;
  conversationId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
}

export interface ExternalApiCallRecord {
  id: string;
  provider: ExternalProvider;
  operation: string;
  status: 'ok' | 'timeout' | 'error';
  httpStatus: number | null;
  durationMs: number;
  attemptCount: number;
  timedOut: boolean;
  requestId: string;
  traceId: string;
  incidentId: string | null;
  investigationId: string | null;
  conversationId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  timestamp: string;
}

export interface ApplicationErrorRecord {
  id: string;
  level: 'warn' | 'error';
  component: string;
  message: string;
  errorCode: string | null;
  requestId: string;
  traceId: string;
  incidentId: string | null;
  investigationId: string | null;
  conversationId: string | null;
  timestamp: string;
}

export interface ProviderLatencySummary {
  provider: ExternalProvider;
  totalCalls: number;
  avgDurationMs: number;
  p95DurationMs: number;
  errorCount: number;
  timeoutCount: number;
}

export interface FailedInvestigationDetail {
  id: string;
  incidentId: string;
  status: string;
  failingStage: string | null;
  failingErrorCode: string | null;
  degradedStages: string[];
  failureMessages: string[];
  durationMs: number | null;
  createdAt: string;
}

export interface FailedChatbotRequestDetail {
  id: string;
  conversationId: string;
  incidentId: string | null;
  investigationId: string | null;
  requestId: string | null;
  degradedSources: string[];
  summary: string;
  createdAt: string;
}

export interface TraceSpanRecord {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  name: string;
  status: 'OK' | 'ERROR';
  durationMs: number;
  startTime: string;
  endTime: string;
  attributes: Record<string, string | number | boolean>;
}

export type DiagnosticsTimeWindow = 'session' | '15m' | '1h' | 'all';

export interface DeveloperDiagnosticsSearchFilter {
  incidentId?: string;
  investigationId?: string;
  conversationId?: string;
  requestId?: string;
  since?: string;
  window?: DiagnosticsTimeWindow;
  limit?: number;
}
