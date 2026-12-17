import {
  AgentExecutionRecord,
  ApiErrorResponse,
  ApplicationErrorRecord,
  ChatTurnResult,
  Conversation,
  ConversationMessage,
  CreateMonitoredServiceRequest,
  DeveloperDiagnosticsSearchFilter,
  EngineeringFeedback,
  ExternalApiCallRecord,
  FailedChatbotRequestDetail,
  FailedInvestigationDetail,
  HealthCheckResponse,
  Incident,
  IncidentHistoryEntry,
  IncidentSeverity,
  IncidentStatus,
  Investigation,
  InvestigationStep,
  MonitoredService,
  OrchestratedInvestigationResult,
  ProviderLatencySummary,
  RecallMemoryResult,
  ReflectMemoryResult,
  ServiceConnectionTestRequest,
  ServiceConnectionTestResult,
  ServiceListResponse,
  ServiceOnboardingSnippets,
  ServiceProbeMode,
  ServiceProbeStatus,
  SubmitFeedbackInput,
  ToolExecutionRecord,
  TraceSpanRecord,
  UpdateMonitoredServiceRequest,
} from '@opsmemory/shared';
import { frontendEnv } from './env';

export interface RequestIdentityHeaders {
  tenantId: string;
  userId: string;
  role?: string;
}

export interface LiveServiceHealthItem {
  service: string;
  displayName?: string;
  environment?: string;
  probeMode?: ServiceProbeMode;
  probeStatus?: ServiceProbeStatus;
  probeLatencyMs?: number | null;
  healthy: boolean | null;
  availability: number | null;
  errorRate5xxPercent: number | null;
  p95LatencySeconds: number | null;
  dbPoolUtilizationPercent: number | null;
  sampledAt: string | null;
}

export interface LiveInfrastructureResponse {
  queriedAt: string;
  services: LiveServiceHealthItem[];
  activeIncidents: Incident[];
  activeCriticalIncidents: Incident[];
  prometheusDegraded: boolean;
  prometheusError?: string;
}

export interface SystemConnectivityCheck {
  name: string;
  configured: boolean;
  status: 'ok' | 'degraded' | 'down' | 'unconfigured';
  latencyMs?: number;
  model?: string;
  message?: string;
}

export interface SystemDiagnosticsResponse {
  timestamp: string;
  backend: {
    status: string;
    service: string;
    version: string;
    environment: string;
    uptimeSeconds: number;
    startedAt?: string;
  };
  connectivity: {
    database: SystemConnectivityCheck;
    prometheus: SystemConnectivityCheck;
    loki: SystemConnectivityCheck;
    hindsight: SystemConnectivityCheck;
    groq: SystemConnectivityCheck;
  };
  configuration: {
    nodeEnv: string;
    logLevel: string;
    defaultTenantId: string;
    groqModel: string;
    hasGroqApiKey: boolean;
    hasHindsightApiUrl: boolean;
    hasHindsightApiKey: boolean;
    hasPrometheusUrl: boolean;
    hasLokiUrl: boolean;
    hasGrafanaUrl: boolean;
  };
  recentErrors: Array<{
    id: string;
    investigationId: string;
    stepType: string;
    status: string;
    errorMessage: string | null;
    createdAt: string;
  }>;
  failedInvestigations: Array<{
    id: string;
    incidentId: string;
    status: string;
    degradedStages: string[];
    failureMessages: string[];
    createdAt: string;
  }>;
}

export interface DeveloperDiagnosticsResponse {
  timestamp: string;
  backend: SystemDiagnosticsResponse['backend'];
  connectivity: SystemDiagnosticsResponse['connectivity'];
  configuration: SystemDiagnosticsResponse['configuration'];
  filter: DeveloperDiagnosticsSearchFilter;
  agentExecutions: AgentExecutionRecord[];
  externalApiCalls: ExternalApiCallRecord[];
  externalApiLatency: ProviderLatencySummary[];
  applicationErrors: ApplicationErrorRecord[];
  providerFailures: {
    groq: ExternalApiCallRecord[];
    hindsight: ExternalApiCallRecord[];
    prometheus: ExternalApiCallRecord[];
    loki: ExternalApiCallRecord[];
  };
  failedInvestigations: FailedInvestigationDetail[];
  failedChatbotRequests: FailedChatbotRequestDetail[];
  traceSpans: TraceSpanRecord[];
}

export class ApiClientError extends Error {
  public readonly status: number;
  public readonly errorBody?: ApiErrorResponse['error'];

  constructor(
    message: string,
    status: number,
    errorBody?: ApiErrorResponse['error'],
  ) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.errorBody = errorBody;
  }
}

function buildIdentityHeaders(identity?: RequestIdentityHeaders): Record<string, string> {
  if (!identity) return {};
  return {
    'X-Tenant-Id': identity.tenantId,
    'X-User-Id': identity.userId,
    ...(identity.role ? { 'X-User-Role': identity.role } : {}),
  };
}

export async function apiRequest<T>(
  path: string,
  options: RequestInit & {
    timeoutMs?: number;
    identity?: RequestIdentityHeaders;
  } = {},
): Promise<T> {
  const { timeoutMs = 8000, headers, identity, ...rest } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(`${frontendEnv.NEXT_PUBLIC_API_BASE_URL}${path}`, {
      ...rest,
      headers: {
        'Content-Type': 'application/json',
        ...buildIdentityHeaders(identity),
        ...headers,
      },
      signal: controller.signal,
      cache: 'no-store',
    });

    const contentType = response.headers.get('content-type') || '';
    const isJson = contentType.includes('application/json');
    const body = isJson ? ((await response.json()) as unknown) : null;

    if (!response.ok) {
      const apiError = body as ApiErrorResponse | null;
      throw new ApiClientError(
        apiError?.error?.message ?? `Request failed with HTTP ${response.status}`,
        response.status,
        apiError?.error,
      );
    }

    return body as T;
  } catch (err) {
    if (err instanceof ApiClientError) {
      throw err;
    }
    if (err instanceof Error && err.name === 'AbortError') {
      throw new ApiClientError(`Request timed out after ${timeoutMs}ms`, 504);
    }
    throw new ApiClientError(
      err instanceof Error ? err.message : 'Network error connecting to backend',
      0,
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchBackendHealth(): Promise<HealthCheckResponse> {
  return apiRequest<HealthCheckResponse>('/api/v1/health', { timeoutMs: 4000 });
}

export async function fetchLiveServiceHealth(): Promise<LiveInfrastructureResponse> {
  return apiRequest<LiveInfrastructureResponse>('/api/v1/diagnostics/services', {
    timeoutMs: 6000,
  });
}

export async function fetchSystemDiagnostics(
  identity?: RequestIdentityHeaders,
): Promise<SystemDiagnosticsResponse> {
  return apiRequest<SystemDiagnosticsResponse>('/api/v1/diagnostics/system', {
    identity,
    timeoutMs: 6000,
  });
}

export async function fetchDeveloperDiagnostics(
  filter: DeveloperDiagnosticsSearchFilter,
  identity: RequestIdentityHeaders,
): Promise<DeveloperDiagnosticsResponse> {
  const params = new URLSearchParams();
  if (filter.incidentId?.trim()) params.set('incidentId', filter.incidentId.trim());
  if (filter.investigationId?.trim()) {
    params.set('investigationId', filter.investigationId.trim());
  }
  if (filter.conversationId?.trim()) {
    params.set('conversationId', filter.conversationId.trim());
  }
  if (filter.requestId?.trim()) params.set('requestId', filter.requestId.trim());
  if (filter.since?.trim()) params.set('since', filter.since.trim());
  if (filter.window) params.set('window', filter.window);
  if (filter.limit !== undefined) params.set('limit', String(filter.limit));

  const qs = params.toString();
  return apiRequest<DeveloperDiagnosticsResponse>(
    `/api/v1/diagnostics/developer${qs ? `?${qs}` : ''}`,
    {
      identity,
      timeoutMs: 8000,
    },
  );
}

export async function fetchIncidents(filter?: {
  status?: IncidentStatus;
  severity?: IncidentSeverity;
  serviceName?: string;
  limit?: number;
}): Promise<{ incidents: Incident[]; total: number }> {
  const params = new URLSearchParams();
  if (filter?.status) params.set('status', filter.status);
  if (filter?.severity) params.set('severity', filter.severity);
  if (filter?.serviceName) params.set('serviceName', filter.serviceName);
  params.set('limit', String(filter?.limit ?? 100));

  const data = await apiRequest<{
    incidents: Incident[];
    pagination?: { total: number };
  }>(`/api/v1/incidents?${params.toString()}`, { timeoutMs: 5000 });

  return {
    incidents: data.incidents,
    total: data.pagination?.total ?? data.incidents.length,
  };
}

export async function fetchIncidentDetail(incidentId: string): Promise<{
  incident: Incident;
  history: IncidentHistoryEntry[];
}> {
  return apiRequest<{ incident: Incident; history: IncidentHistoryEntry[] }>(
    `/api/v1/incidents/${encodeURIComponent(incidentId)}`,
    { timeoutMs: 5000 },
  );
}

export async function fetchIncidentInvestigations(
  incidentId: string,
): Promise<Investigation[]> {
  const data = await apiRequest<{ investigations: Investigation[] }>(
    `/api/v1/incidents/${encodeURIComponent(incidentId)}/investigations`,
    { timeoutMs: 5000 },
  );
  return data.investigations;
}

export async function fetchInvestigationDetail(investigationId: string): Promise<{
  investigation: Investigation;
  timeline: InvestigationStep[];
  feedback: EngineeringFeedback[];
}> {
  return apiRequest<{
    investigation: Investigation;
    timeline: InvestigationStep[];
    feedback: EngineeringFeedback[];
  }>(`/api/v1/investigations/${encodeURIComponent(investigationId)}`, {
    timeoutMs: 5000,
  });
}

export async function startIncidentInvestigation(
  incidentId: string,
  identity: RequestIdentityHeaders,
): Promise<OrchestratedInvestigationResult> {
  return apiRequest<OrchestratedInvestigationResult>(
    `/api/v1/incidents/${encodeURIComponent(incidentId)}/investigate`,
    {
      method: 'POST',
      identity,
      timeoutMs: 45000,
      body: JSON.stringify({
        tenantId: identity.tenantId,
        userId: identity.userId,
        triggerSource: 'MANUAL',
      }),
    },
  );
}

export async function resumeInvestigation(
  investigationId: string,
  identity: RequestIdentityHeaders,
): Promise<OrchestratedInvestigationResult> {
  return apiRequest<OrchestratedInvestigationResult>(
    `/api/v1/investigations/${encodeURIComponent(investigationId)}/resume`,
    {
      method: 'POST',
      identity,
      timeoutMs: 45000,
      body: JSON.stringify({ userId: identity.userId }),
    },
  );
}

export async function submitInvestigationFeedback(
  investigationId: string,
  body: SubmitFeedbackInput,
  identity: RequestIdentityHeaders,
): Promise<{
  feedback: EngineeringFeedback;
  investigation: Investigation;
  timeline: InvestigationStep[];
}> {
  return apiRequest(
    `/api/v1/investigations/${encodeURIComponent(investigationId)}/feedback`,
    {
      method: 'POST',
      identity,
      timeoutMs: 15000,
      body: JSON.stringify({ ...body, tenantId: identity.tenantId }),
    },
  );
}

export async function fetchConversations(
  identity: RequestIdentityHeaders,
  incidentId?: string,
): Promise<Conversation[]> {
  const qs = incidentId ? `?incidentId=${encodeURIComponent(incidentId)}` : '';
  const data = await apiRequest<{ conversations: Conversation[] }>(
    `/api/v1/conversations${qs}`,
    { identity, timeoutMs: 5000 },
  );
  return data.conversations;
}

export async function createConversation(
  input: { incidentId?: string; serviceName?: string; title?: string },
  identity: RequestIdentityHeaders,
): Promise<Conversation> {
  const data = await apiRequest<{ conversation: Conversation }>(
    '/api/v1/conversations',
    {
      method: 'POST',
      identity,
      timeoutMs: 5000,
      body: JSON.stringify(input),
    },
  );
  return data.conversation;
}

export async function restoreConversation(
  conversationId: string,
  identity: RequestIdentityHeaders,
): Promise<{
  conversation: Conversation;
  messages: ConversationMessage[];
  activeIncident: Incident | null;
  activeInvestigation: Investigation | null;
}> {
  return apiRequest(
    `/api/v1/conversations/${encodeURIComponent(conversationId)}`,
    { identity, timeoutMs: 5000 },
  );
}

export async function sendChatMessage(
  conversationId: string,
  input: { message: string; incidentId?: string; serviceName?: string },
  identity: RequestIdentityHeaders,
): Promise<ChatTurnResult> {
  return apiRequest<ChatTurnResult>(
    `/api/v1/conversations/${encodeURIComponent(conversationId)}/messages`,
    {
      method: 'POST',
      identity,
      timeoutMs: 30000,
      body: JSON.stringify(input),
    },
  );
}

export async function streamChatMessage(
  conversationId: string,
  input: { message: string; incidentId?: string; serviceName?: string },
  identity: RequestIdentityHeaders,
  handlers: {
    onStatus?: (stage: string) => void;
    onTools?: (tools: ToolExecutionRecord[]) => void;
    onToken?: (chunk: string) => void;
  },
): Promise<ChatTurnResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 35000);

  try {
    const response = await fetch(
      `${frontendEnv.NEXT_PUBLIC_API_BASE_URL}/api/v1/conversations/${encodeURIComponent(conversationId)}/messages/stream`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          ...buildIdentityHeaders(identity),
        },
        body: JSON.stringify(input),
        signal: controller.signal,
        cache: 'no-store',
      },
    );

    if (!response.ok || !response.body) {
      return sendChatMessage(conversationId, input, identity);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let finalResult: ChatTurnResult | null = null;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const events = buffer.split('\n\n');
      buffer = events.pop() ?? '';

      for (const block of events) {
        const lines = block.split('\n');
        let eventName = 'message';
        let dataLine = '';
        for (const line of lines) {
          if (line.startsWith('event:')) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLine += line.slice(5).trim();
          }
        }
        if (!dataLine) continue;
        const parsed = JSON.parse(dataLine) as Record<string, unknown>;

        if (eventName === 'status' && typeof parsed.stage === 'string') {
          handlers.onStatus?.(parsed.stage);
        } else if (eventName === 'tools' && Array.isArray(parsed.toolExecutions)) {
          handlers.onTools?.(parsed.toolExecutions as ToolExecutionRecord[]);
        } else if (eventName === 'token' && typeof parsed.chunk === 'string') {
          handlers.onToken?.(parsed.chunk);
        } else if (eventName === 'complete') {
          finalResult = parsed as unknown as ChatTurnResult;
        } else if (eventName === 'error') {
          throw new ApiClientError(
            typeof parsed.message === 'string' ? parsed.message : 'Streaming failed',
            500,
          );
        }
      }
    }

    if (!finalResult) {
      throw new ApiClientError('Stream ended before final response payload', 502);
    }
    return finalResult;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchMemories(
  query: string,
  identity: RequestIdentityHeaders,
  service?: string,
): Promise<{
  tenantId: string;
  recall: RecallMemoryResult;
  feedbackHistory: EngineeringFeedback[];
}> {
  const params = new URLSearchParams();
  params.set('q', query.trim() || 'incident root cause resolution');
  if (service?.trim()) params.set('service', service.trim());
  params.set('limit', '20');

  return apiRequest(`/api/v1/memories?${params.toString()}`, {
    identity,
    timeoutMs: 8000,
  });
}

export async function reflectMemoryPatterns(
  topic: string,
  identity: RequestIdentityHeaders,
  affectedService?: string,
): Promise<{ tenantId: string; reflection: ReflectMemoryResult }> {
  return apiRequest('/api/v1/memories/reflect', {
    method: 'POST',
    identity,
    timeoutMs: 12000,
    body: JSON.stringify({
      topic,
      ...(affectedService?.trim() ? { affectedService: affectedService.trim() } : {}),
    }),
  });
}

export async function fetchMonitoredServices(
  identity: RequestIdentityHeaders,
): Promise<ServiceListResponse> {
  return apiRequest('/api/v1/services', { identity, timeoutMs: 8000 });
}

export async function fetchMonitoredServiceDetail(
  serviceId: string,
  identity: RequestIdentityHeaders,
): Promise<{ service: MonitoredService; snippets: ServiceOnboardingSnippets }> {
  return apiRequest(`/api/v1/services/${encodeURIComponent(serviceId)}`, {
    identity,
    timeoutMs: 8000,
  });
}

export async function testServiceConnection(
  input: ServiceConnectionTestRequest,
  identity: RequestIdentityHeaders,
): Promise<ServiceConnectionTestResult> {
  return apiRequest('/api/v1/services/test-connection', {
    method: 'POST',
    identity,
    timeoutMs: 12000,
    body: JSON.stringify(input),
  });
}

export async function createMonitoredService(
  input: CreateMonitoredServiceRequest,
  identity: RequestIdentityHeaders,
): Promise<{
  service: MonitoredService;
  snippets: ServiceOnboardingSnippets;
  prometheusSync: { targetsFilePath: string; targetCount: number; syncedAt: string; reloaded: boolean | null };
}> {
  return apiRequest('/api/v1/services', {
    method: 'POST',
    identity,
    timeoutMs: 12000,
    body: JSON.stringify(input),
  });
}

export async function updateMonitoredService(
  serviceId: string,
  input: UpdateMonitoredServiceRequest,
  identity: RequestIdentityHeaders,
): Promise<{
  service: MonitoredService;
  snippets: ServiceOnboardingSnippets;
  prometheusSync: { targetsFilePath: string; targetCount: number; syncedAt: string; reloaded: boolean | null };
}> {
  return apiRequest(`/api/v1/services/${encodeURIComponent(serviceId)}`, {
    method: 'PATCH',
    identity,
    timeoutMs: 12000,
    body: JSON.stringify(input),
  });
}

export async function probeMonitoredServiceNow(
  serviceId: string,
  identity: RequestIdentityHeaders,
): Promise<{
  service: MonitoredService;
  probeStatus: ServiceProbeStatus;
  httpStatus: number | null;
  latencyMs: number | null;
  error: string | null;
  alertAction: 'none' | 'fired' | 'resolved';
}> {
  return apiRequest(`/api/v1/services/${encodeURIComponent(serviceId)}/probe`, {
    method: 'POST',
    identity,
    timeoutMs: 12000,
  });
}

export async function simulateServiceAlert(
  serviceId: string,
  identity: RequestIdentityHeaders,
  input?: { alertName?: string; severity?: 'SEV1' | 'SEV2' | 'SEV3' | 'SEV4'; summary?: string },
): Promise<{ processedCount: number; createdCount: number; duplicateCount: number; incidents: Incident[] }> {
  return apiRequest(`/api/v1/services/${encodeURIComponent(serviceId)}/simulate-alert`, {
    method: 'POST',
    identity,
    timeoutMs: 10000,
    body: JSON.stringify(input ?? {}),
  });
}

export async function deleteMonitoredService(
  serviceId: string,
  identity: RequestIdentityHeaders,
): Promise<{ deleted: boolean; id: string }> {
  return apiRequest(`/api/v1/services/${encodeURIComponent(serviceId)}`, {
    method: 'DELETE',
    identity,
    timeoutMs: 8000,
  });
}

export async function syncPrometheusTargets(
  identity: RequestIdentityHeaders,
): Promise<{ targetsFilePath: string; targetCount: number; syncedAt: string; reloaded: boolean | null }> {
  return apiRequest('/api/v1/services/sync-prometheus', {
    method: 'POST',
    identity,
    timeoutMs: 8000,
  });
}
