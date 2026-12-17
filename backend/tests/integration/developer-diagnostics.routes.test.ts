import { randomUUID } from 'crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Conversation,
  ConversationMessage,
  ConversationMessageRole,
  EngineeringFeedback,
  ErrorCode,
  FeedbackMemoryStatus,
  FeedbackVerdict,
  Incident,
  IncidentSeverity,
  IncidentSource,
  IncidentStatus,
  Investigation,
  InvestigationStatus,
  InvestigationStep,
  InvestigationStepStatus,
  InvestigationStepType,
  RootCauseDecision,
} from '@opsmemory/shared';
import { DiagnosticAgent } from '../../src/agents/diagnostic.agent';
import { MemoryRetrievalAgent } from '../../src/agents/memory-retrieval.agent';
import {
  AgentOrchestrator,
  IncidentStorePort,
} from '../../src/agents/orchestrator';
import { ResolutionAgent } from '../../src/agents/resolution.agent';
import { RootCauseAnalysisAgent } from '../../src/agents/root-cause-analysis.agent';
import { createApp } from '../../src/app';
import { resetEnvConfigCache } from '../../src/config/env';
import * as dbPool from '../../src/db/pool';
import {
  ConversationContextPatch,
  ConversationStore,
} from '../../src/db/repositories/conversation.repository';
import {
  InvestigationStatePatch,
  InvestigationStore,
  ORCHESTRATION_STEP_ORDER,
} from '../../src/db/repositories/investigation.repository';
import { GroqLlmService, GroqSdkAdapter } from '../../src/integrations/groq/groq.client';
import {
  HindsightIntegrationClient,
  HindsightSdkAdapter,
} from '../../src/integrations/hindsight/hindsight.client';
import { LokiClient } from '../../src/integrations/monitoring/loki.client';
import { PrometheusClient } from '../../src/integrations/monitoring/prometheus.client';
import {
  ConversationalIntelligenceService,
  IncidentLookupPort,
} from '../../src/services/chat/conversational-intelligence.service';
import { InfrastructureProbeService } from '../../src/services/chat/infrastructure-probe.service';
import { LearningService } from '../../src/services/learning/learning.service';
import { MemoryService } from '../../src/services/memory/memory.service';
import { diagnosticsTracker } from '../../src/telemetry/diagnostics-tracker';
import { clearTraceSpansBuffer } from '../../src/telemetry/tracing';
import { runWithRequestContext } from '../../src/utils/request-context';

class InMemoryInvestigationStore implements InvestigationStore {
  public readonly investigations = new Map<string, Investigation>();
  public readonly steps = new Map<string, InvestigationStep[]>();
  public readonly feedbacks: EngineeringFeedback[] = [];

  async createOrGetActive(params: {
    incidentId: string;
    tenantId: string;
    triggerSource: 'AUTO' | 'CHAT' | 'MANUAL';
  }): Promise<{ created: boolean; investigation: Investigation; timeline: InvestigationStep[] }> {
    const now = new Date().toISOString();
    const id = randomUUID();
    const investigation: Investigation = {
      id,
      incidentId: params.incidentId,
      tenantId: params.tenantId,
      status: InvestigationStatus.RUNNING,
      triggerSource: params.triggerSource,
      hypothesis: null,
      rootCauseSummary: null,
      confidenceScore: null,
      recommendedActions: [],
      memoryReferences: [],
      diagnosticResult: null,
      memoryRetrievalResult: null,
      rcaResult: null,
      resolutionPlan: null,
      degradedStages: [],
      failureMessages: [],
      durationMs: null,
      startedAt: now,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.investigations.set(id, investigation);

    const timeline: InvestigationStep[] = ORCHESTRATION_STEP_ORDER.map((stepType) => ({
      id: randomUUID(),
      investigationId: id,
      stepType,
      status: InvestigationStepStatus.PENDING,
      summary: null,
      payload: {},
      errorMessage: null,
      durationMs: null,
      attemptCount: 0,
      startedAt: null,
      completedAt: null,
      createdAt: now,
    }));
    this.steps.set(id, timeline);
    return { created: true, investigation, timeline };
  }

  async findById(id: string): Promise<Investigation | null> {
    return this.investigations.get(id) ?? null;
  }

  async listByIncidentId(incidentId: string): Promise<Investigation[]> {
    return Array.from(this.investigations.values()).filter(
      (i) => i.incidentId === incidentId,
    );
  }

  async getTimeline(investigationId: string): Promise<InvestigationStep[]> {
    return (this.steps.get(investigationId) ?? []).map((s) => ({ ...s }));
  }

  async markStepInProgress(
    investigationId: string,
    stepType: InvestigationStepType,
    attemptCount: number,
  ): Promise<void> {
    const step = (this.steps.get(investigationId) ?? []).find(
      (s) => s.stepType === stepType,
    );
    if (step) {
      step.status = InvestigationStepStatus.IN_PROGRESS;
      step.attemptCount = attemptCount;
      step.startedAt = step.startedAt ?? new Date().toISOString();
    }
  }

  async completeStep(
    investigationId: string,
    stepType: InvestigationStepType,
    data: {
      status: InvestigationStepStatus;
      summary: string;
      payload: Record<string, unknown>;
      errorMessage: string | null;
      durationMs: number;
      attemptCount: number;
    },
  ): Promise<void> {
    const step = (this.steps.get(investigationId) ?? []).find(
      (s) => s.stepType === stepType,
    );
    if (step) {
      step.status = data.status;
      step.summary = data.summary;
      step.payload = data.payload;
      step.errorMessage = data.errorMessage;
      step.durationMs = data.durationMs;
      step.attemptCount = data.attemptCount;
      step.completedAt = new Date().toISOString();
    }
  }

  async updateInvestigationState(
    investigationId: string,
    patch: InvestigationStatePatch,
  ): Promise<Investigation> {
    const current = this.investigations.get(investigationId)!;
    const updated: Investigation = {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.investigations.set(investigationId, updated);
    return updated;
  }

  async saveEngineeringFeedback(input: {
    tenantId: string;
    incidentId: string;
    investigationId: string;
    verdict: FeedbackVerdict;
    rootCauseDecision: RootCauseDecision;
    proposedRootCause: string | null;
    verifiedSuccess: boolean;
    verifiedRootCause: string | null;
    attemptedResolution: string | null;
    resolutionNotes: string;
    additionalObservations: string[];
    submittedBy: string;
    syncedToMemory: boolean;
    memoryDegraded: boolean;
    memoryStatus: FeedbackMemoryStatus;
    memoryIdempotencyKey: string;
    correctedAt: string | null;
  }): Promise<EngineeringFeedback> {
    const now = new Date().toISOString();
    const record: EngineeringFeedback = {
      id: randomUUID(),
      ...input,
      createdAt: now,
      updatedAt: now,
    };
    this.feedbacks.push(record);
    return record;
  }

  async findFeedbackByIdempotencyKey(
    tenantId: string,
    key: string,
  ): Promise<EngineeringFeedback | null> {
    return (
      this.feedbacks.find(
        (f) =>
          f.tenantId === tenantId &&
          f.memoryIdempotencyKey === key &&
          f.syncedToMemory,
      ) ?? null
    );
  }

  async listVerifiedFeedback(): Promise<EngineeringFeedback[]> {
    return [...this.feedbacks];
  }
}

class InMemoryIncidentStore implements IncidentStorePort, IncidentLookupPort {
  constructor(public incident: Incident) {}

  async findById(id: string): Promise<Incident | null> {
    return this.incident.id === id ? this.incident : null;
  }

  async list(): Promise<{ incidents: Incident[]; total: number }> {
    return { incidents: [this.incident], total: 1 };
  }

  async updateStatus(id: string, targetStatus: IncidentStatus): Promise<Incident> {
    if (this.incident.id === id) {
      this.incident = { ...this.incident, status: targetStatus };
    }
    return this.incident;
  }
}

class InMemoryConversationStore implements ConversationStore {
  public readonly conversations = new Map<string, Conversation>();
  public readonly messages = new Map<string, ConversationMessage[]>();

  async createConversation(input: {
    tenantId: string;
    userId: string;
    incidentId?: string | null;
    activeInvestigationId?: string | null;
    activeService?: string | null;
    title: string;
  }): Promise<Conversation> {
    const now = new Date().toISOString();
    const conv: Conversation = {
      id: randomUUID(),
      tenantId: input.tenantId,
      userId: input.userId,
      incidentId: input.incidentId ?? null,
      activeInvestigationId: input.activeInvestigationId ?? null,
      activeService: input.activeService ?? null,
      title: input.title,
      summary: null,
      summarizedMessageCount: 0,
      createdBy: input.userId,
      lastMessageAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.conversations.set(conv.id, conv);
    this.messages.set(conv.id, []);
    return conv;
  }

  async findById(
    id: string,
    scope?: { tenantId: string; userId?: string },
  ): Promise<Conversation | null> {
    const conv = this.conversations.get(id);
    if (!conv) return null;
    if (scope?.tenantId && conv.tenantId !== scope.tenantId) return null;
    if (scope?.userId && conv.userId !== null && conv.userId !== scope.userId) return null;
    return conv;
  }

  async listByScope(): Promise<Conversation[]> {
    return Array.from(this.conversations.values());
  }

  async appendMessage(input: {
    conversationId: string;
    incidentId?: string | null;
    investigationId?: string | null;
    role: ConversationMessageRole;
    content: string;
    metadata?: Record<string, unknown>;
  }): Promise<ConversationMessage> {
    const msg: ConversationMessage = {
      id: randomUUID(),
      conversationId: input.conversationId,
      incidentId: input.incidentId ?? null,
      investigationId: input.investigationId ?? null,
      role: input.role,
      content: input.content,
      metadata: input.metadata ?? {},
      createdAt: new Date().toISOString(),
    };
    const list = this.messages.get(input.conversationId) ?? [];
    list.push(msg);
    this.messages.set(input.conversationId, list);
    return msg;
  }

  async getMessages(conversationId: string, limit = 100): Promise<ConversationMessage[]> {
    return (this.messages.get(conversationId) ?? []).slice(-limit);
  }

  async updateContext(
    conversationId: string,
    patch: ConversationContextPatch,
  ): Promise<Conversation> {
    const existing = this.conversations.get(conversationId)!;
    const updated: Conversation = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.conversations.set(conversationId, updated);
    return updated;
  }
}

function makeIncident(): Incident {
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    incidentCode: 'INC-DIAG-2026',
    title: 'Order Service 5xx surge on checkout endpoint',
    description: 'Downstream payment-service requests timing out',
    severity: IncidentSeverity.HIGH,
    status: IncidentStatus.OPEN,
    source: IncidentSource.GRAFANA_WEBHOOK,
    serviceName: 'order-service',
    environment: 'production',
    alertName: 'OrderServiceHigh5xx',
    fingerprint: 'fp-order-5xx-01',
    labels: { service: 'order-service' },
    annotations: { summary: 'Order 5xx > 15%' },
    startedAt: now,
    acknowledgedAt: null,
    resolvedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

describe('Developer Diagnostics HTTP Routes & Failure Correlation', () => {
  const TEST_GROQ_KEY = 'gsk_do_not_expose_secret_token_xyz';
  const TEST_HINDSIGHT_KEY = 'hs_do_not_expose_secret_token_abc';

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = 'postgresql://opsmemory:secretpass@localhost:5432/opsmemory';
    process.env.GROQ_API_KEY = TEST_GROQ_KEY;
    process.env.HINDSIGHT_API_KEY = TEST_HINDSIGHT_KEY;
    process.env.GROQ_TIMEOUT_MS = '1000';
    process.env.MONITORING_TIMEOUT_MS = '1000';
    process.env.HINDSIGHT_TIMEOUT_MS = '1000';
    resetEnvConfigCache();
    diagnosticsTracker.clearInMemoryBuffers();
    clearTraceSpansBuffer();

    vi.spyOn(dbPool, 'checkDatabaseHealth').mockResolvedValue({
      name: 'postgresql',
      status: 'ok',
      latencyMs: 2,
    });
  });

  it('enforces authorization on diagnostics routes (401 unauthenticated, 403 forbidden role)', async () => {
    const app = createApp();

    const unauthDev = await request(app).get('/api/v1/diagnostics/developer');
    expect(unauthDev.status).toBe(401);
    expect(unauthDev.body.error.code).toBe(ErrorCode.UNAUTHORIZED);

    const unauthSys = await request(app).get('/api/v1/diagnostics/system');
    expect(unauthSys.status).toBe(401);

    const forbiddenRole = await request(app)
      .get('/api/v1/diagnostics/developer')
      .set('X-Tenant-Id', 'default-tenant')
      .set('X-User-Id', 'alice')
      .set('X-User-Role', 'guest');
    expect(forbiddenRole.status).toBe(403);
    expect(forbiddenRole.body.error.code).toBe(ErrorCode.FORBIDDEN);

    const anonUser = await request(app)
      .get('/api/v1/diagnostics/developer')
      .set('X-Tenant-Id', 'default-tenant')
      .set('X-User-Id', 'anonymous');
    expect(anonUser.status).toBe(403);
  });

  it('identifies exact failing investigation stage and redacts all secrets over /api/v1/diagnostics/developer', async () => {
    const incident = makeIncident();
    const incidentStore = new InMemoryIncidentStore(incident);
    const invStore = new InMemoryInvestigationStore();

    const okProm = new PrometheusClient({
      baseUrl: 'http://prometheus:9090',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            status: 'success',
            data: {
              resultType: 'matrix',
              result: [{ metric: {}, values: [[Math.floor(Date.now() / 1000), '0.42']] }],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });

    const okLoki = new LokiClient({
      baseUrl: 'http://loki:3100',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ status: 'success', data: { resultType: 'streams', result: [] } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });

    const okHindsightSdk: HindsightSdkAdapter = {
      createBank: async () => ({ ok: true }),
      retain: async () => ({ id: 'm1' }),
      recall: async () => ({ results: [] }),
      reflect: async () => ({ text: '' }),
    };

    const failingGroqSdk: GroqSdkAdapter = {
      createChatCompletion: async () => {
        throw Object.assign(
          new Error(`Groq upstream 502 with secret ${TEST_GROQ_KEY}`),
          { status: 502 },
        );
      },
    };

    const memoryService = new MemoryService(new HindsightIntegrationClient(okHindsightSdk));
    const groqClient = new GroqLlmService(failingGroqSdk);

    const orchestrator = new AgentOrchestrator({
      diagnostic: new DiagnosticAgent(okProm, okLoki),
      memoryRetrieval: new MemoryRetrievalAgent(memoryService),
      rca: new RootCauseAnalysisAgent(groqClient),
      resolution: new ResolutionAgent(groqClient),
      learning: new LearningService(memoryService, invStore),
      investigationStore: invStore,
      incidentStore,
    });

    const reqId = `req-orch-${randomUUID()}`;
    const outcome = await runWithRequestContext(reqId, () =>
      orchestrator.investigateIncident({
        incidentId: incident.id,
        tenantId: 'default-tenant',
        triggerSource: 'AUTO',
      }),
    );

    const app = createApp();
    const res = await request(app)
      .get(`/api/v1/diagnostics/developer?investigationId=${outcome.investigation.id}`)
      .set('X-Tenant-Id', 'default-tenant')
      .set('X-User-Id', 'sre-lead')
      .set('X-User-Role', 'developer');

    expect(res.status).toBe(200);
    const bodyText = JSON.stringify(res.body);
    expect(bodyText).not.toContain(TEST_GROQ_KEY);
    expect(bodyText).not.toContain(TEST_HINDSIGHT_KEY);
    expect(bodyText).not.toContain('secretpass');

    expect(res.body.failedInvestigations.length).toBeGreaterThan(0);
    expect(res.body.providerFailures.groq.length).toBeGreaterThan(0);
    expect(res.body.externalApiLatency.some((p: { provider: string }) => p.provider === 'groq')).toBe(
      true,
    );

    const agentNames = res.body.agentExecutions.map((a: { agentName: string }) => a.agentName);
    expect(agentNames).toContain('diagnostic_agent');
    expect(agentNames).toContain('root_cause_analysis_agent');
    expect(agentNames).toContain('resolution_agent');
    expect(agentNames).toContain('orchestrator');

    const rcaExec = res.body.agentExecutions.find(
      (a: { agentName: string }) => a.agentName === 'root_cause_analysis_agent',
    );
    expect(rcaExec).toMatchObject({
      outputStatus: 'FAILED',
      errorCode: 'GROQ_ANALYSIS_FAILED',
      requestId: reqId,
      investigationId: outcome.investigation.id,
    });
    expect(res.body.traceSpans.length).toBeGreaterThan(0);
  });

  it('correlates failed chatbot requests by conversationId and requestId', async () => {
    const incident = makeIncident();
    const incidentStore = new InMemoryIncidentStore(incident);
    const invStore = new InMemoryInvestigationStore();
    const convStore = new InMemoryConversationStore();

    const memoryService = new MemoryService(
      new HindsightIntegrationClient({
        createBank: async () => ({ ok: true }),
        retain: async () => ({ id: 'm1' }),
        recall: async () => ({ results: [] }),
        reflect: async () => ({ text: '' }),
      }),
    );

    const failingGroq = new GroqLlmService({
      createChatCompletion: async () => {
        throw new Error('Groq inference connection reset');
      },
    });

    const prom = new PrometheusClient({
      baseUrl: 'http://prometheus:9090',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ status: 'success', data: { resultType: 'vector', result: [] } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });

    const chatbot = new ConversationalIntelligenceService({
      conversations: convStore,
      incidents: incidentStore,
      investigations: invStore,
      memory: memoryService,
      probe: new InfrastructureProbeService(prom, incidentStore),
      llm: failingGroq,
    });

    const conv = await chatbot.createSession({
      tenantId: 'default-tenant',
      userId: 'sre-alice',
      incidentId: incident.id,
    });

    const chatReqId = `req-chat-${randomUUID()}`;
    await runWithRequestContext(chatReqId, () =>
      chatbot.sendMessage({
        conversationId: conv.id,
        tenantId: 'default-tenant',
        userId: 'sre-alice',
        message: 'Why did Order Service start throwing 500s?',
      }),
    );

    const app = createApp();
    const res = await request(app)
      .get(`/api/v1/diagnostics/developer?conversationId=${conv.id}&requestId=${chatReqId}`)
      .set('X-Tenant-Id', 'default-tenant')
      .set('X-User-Id', 'sre-alice')
      .set('X-User-Role', 'sre');

    expect(res.status).toBe(200);
    expect(res.body.failedChatbotRequests.length).toBeGreaterThan(0);
    expect(res.body.failedChatbotRequests[0]).toMatchObject({
      conversationId: conv.id,
      requestId: chatReqId,
    });
    expect(res.body.providerFailures.groq.length).toBeGreaterThan(0);
  });
});
