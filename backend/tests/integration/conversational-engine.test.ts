import { randomUUID } from 'crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Conversation,
  ConversationMessage,
  ConversationMessageRole,
  Incident,
  IncidentSeverity,
  IncidentSource,
  IncidentStatus,
  Investigation,
  InvestigationStatus,
  MemoryCategory,
  MemoryVerificationResult,
} from '@opsmemory/shared';
import { createApp } from '../../src/app';
import { resetEnvConfigCache } from '../../src/config/env';
import {
  ConversationContextPatch,
  ConversationStore,
  conversationRepository,
} from '../../src/db/repositories/conversation.repository';
import { GroqLlmService, GroqSdkAdapter } from '../../src/integrations/groq/groq.client';
import {
  HindsightBankConfig,
  HindsightIntegrationClient,
  HindsightRecallFact,
  HindsightRecallOptions,
  HindsightReflectOptions,
  HindsightRetainOptions,
  HindsightSdkAdapter,
} from '../../src/integrations/hindsight/hindsight.client';
import { PrometheusClient } from '../../src/integrations/monitoring/prometheus.client';
import {
  ConversationalIntelligenceService,
  IncidentLookupPort,
} from '../../src/services/chat/conversational-intelligence.service';
import { InfrastructureProbeService } from '../../src/services/chat/infrastructure-probe.service';
import { MemoryService } from '../../src/services/memory/memory.service';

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

  async listByScope(scope: {
    tenantId: string;
    userId?: string;
    incidentId?: string;
    limit?: number;
  }): Promise<Conversation[]> {
    return Array.from(this.conversations.values()).filter((c) => {
      if (c.tenantId !== scope.tenantId) return false;
      if (scope.userId && c.userId !== scope.userId) return false;
      if (scope.incidentId && c.incidentId !== scope.incidentId) return false;
      return true;
    });
  }

  async appendMessage(input: {
    conversationId: string;
    incidentId?: string | null;
    investigationId?: string | null;
    role: ConversationMessageRole;
    content: string;
    metadata?: Record<string, unknown>;
  }): Promise<ConversationMessage> {
    const now = new Date().toISOString();
    const msg: ConversationMessage = {
      id: randomUUID(),
      conversationId: input.conversationId,
      incidentId: input.incidentId ?? null,
      investigationId: input.investigationId ?? null,
      role: input.role,
      content: input.content,
      metadata: input.metadata ?? {},
      createdAt: now,
    };
    const list = this.messages.get(input.conversationId) ?? [];
    list.push(msg);
    this.messages.set(input.conversationId, list);
    return msg;
  }

  async getMessages(conversationId: string, limit = 100): Promise<ConversationMessage[]> {
    const list = this.messages.get(conversationId) ?? [];
    return list.slice(-limit);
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

class InMemoryHindsightSdk implements HindsightSdkAdapter {
  public readonly records: Array<HindsightRecallFact & { bankId: string }> = [];

  async createBank(_bankId: string, _config?: HindsightBankConfig): Promise<unknown> {
    return { ok: true };
  }

  async retain(
    bankId: string,
    content: string,
    options?: HindsightRetainOptions,
  ): Promise<unknown> {
    const id = `mem-${this.records.length + 1}`;
    this.records.push({
      bankId,
      id,
      text: content,
      type: 'experience',
      metadata: options?.metadata ?? {},
      tags: options?.tags ?? [],
      occurred_start:
        options?.timestamp instanceof Date
          ? options.timestamp.toISOString()
          : options?.timestamp,
    });
    return { id };
  }

  async recall(
    bankId: string,
    query: string,
    options?: HindsightRecallOptions,
  ): Promise<{ results: HindsightRecallFact[] }> {
    const tokens = query
      .toLowerCase()
      .split(/\W+/)
      .filter((t) => t.length > 2);

    const results = this.records
      .filter((r) => r.bankId === bankId)
      .filter((r) => {
        if (!options?.tags || options.tags.length === 0) return true;
        return options.tags.every((tag) => (r.tags ?? []).includes(tag));
      })
      .map((r) => {
        const lower = r.text.toLowerCase();
        const hits = tokens.filter((t) => lower.includes(t)).length;
        return {
          ...r,
          scores: { reranker: tokens.length > 0 ? Math.round((hits / tokens.length) * 100) / 100 : 0 },
        };
      });

    return { results };
  }

  async reflect(_bankId: string, _query: string, _options?: HindsightReflectOptions) {
    return { text: '' };
  }
}

describe('OpsMemory Conversational Intelligence Engine Integration', () => {
  beforeEach(() => {
    process.env.DATABASE_URL = 'postgresql://opsmemory:pass@localhost:5432/opsmemory';
    process.env.HINDSIGHT_API_URL = 'http://localhost:8888';
    process.env.HINDSIGHT_RECALL_MIN_SCORE = '0.15';
    process.env.PROMETHEUS_URL = 'http://prometheus:9090';
    process.env.GROQ_API_KEY = 'gsk_test_dummy';
    process.env.NODE_ENV = 'test';
    resetEnvConfigCache();
  });

  function buildHarness() {
    const paymentIncident: Incident = {
      id: '11111111-1111-4111-8111-111111111111',
      incidentCode: 'INC-20261216-PAY1',
      externalId: 'grafana:pay1',
      fingerprint: 'pay1',
      alertName: 'DatabaseConnectionExhaustion',
      title: 'Payment Service database connection pool exhaustion',
      description: 'db_connection_utilization_ratio = 1.0',
      severity: IncidentSeverity.SEV1,
      status: IncidentStatus.AWAITING_ENGINEER_FEEDBACK,
      source: IncidentSource.GRAFANA,
      serviceName: 'payment-service',
      environment: 'simulation',
      labels: { service: 'payment-service' },
      annotations: {},
      occurrenceCount: 1,
      startedAt: '2026-12-16T03:00:00.000Z',
      lastSeenAt: '2026-12-16T03:00:00.000Z',
      resolvedAt: null,
      createdAt: '2026-12-16T03:00:01.000Z',
      updatedAt: '2026-12-16T03:00:01.000Z',
    };

    const paymentInvestigation: Investigation = {
      id: '22222222-2222-4222-8222-222222222222',
      incidentId: paymentIncident.id,
      tenantId: 'acme',
      status: InvestigationStatus.AWAITING_ENGINEER_FEEDBACK,
      triggerSource: 'AUTO',
      hypothesis: 'Database connection pool exhaustion in payment-service',
      rootCauseSummary:
        'Prometheus shows db_connection_utilization_percent=100% and Loki logs show DbPoolExhaustedError.',
      confidenceScore: 0.78,
      recommendedActions: ['Inspect pg_stat_activity and connection pool leaks'],
      memoryReferences: ['inc-prev-pay-1'],
      diagnosticResult: {
        incidentId: paymentIncident.id,
        investigationId: '22222222-2222-4222-8222-222222222222',
        affectedService: 'payment-service',
        timeWindow: {
          start: '2026-12-16T02:50:00.000Z',
          end: '2026-12-16T03:05:00.000Z',
          baselineStart: '2026-12-16T02:24:00.000Z',
          baselineEnd: '2026-12-16T02:49:00.000Z',
          stepSeconds: 15,
        },
        metricsRetrieved: [
          {
            metricName: 'db_connection_utilization_percent',
            query: '100 * max(db_connection_utilization_ratio{service="payment-service"})',
            unit: '%',
            currentValue: 100,
            currentAverage: 98,
            baselineAverage: 20,
            deltaPercent: 390,
            sampleCount: 4,
            latestTimestamp: '2026-12-16T03:02:00.000Z',
            status: 'ok',
          },
        ],
        relevantLogEntries: [],
        recurringErrorPatterns: [
          {
            pattern: 'DbPoolExhaustedError: all <N> connections in use',
            count: 5,
            sampleMessage: 'DbPoolExhaustedError: all 10 connections in use',
            firstSeen: '2026-12-16T03:00:10.000Z',
            lastSeen: '2026-12-16T03:02:00.000Z',
          },
        ],
        observedAnomalies: [
          {
            code: 'DB_CONNECTION_EXHAUSTION',
            severity: 'critical',
            metricOrSource: 'db_connection_utilization_percent',
            observedValue: '100%',
            baselineOrThreshold: 'baseline avg 20%',
            description: 'DB connection pool saturated',
            detectedAt: '2026-12-16T03:02:00.000Z',
          },
        ],
        evidenceTimestamps: ['2026-12-16T03:02:00.000Z'],
        missingInformation: [],
        diagnosticSummary: 'DB connection pool saturated at 100%',
        generatedAt: '2026-12-16T03:03:00.000Z',
      },
      memoryRetrievalResult: null,
      rcaResult: null,
      resolutionPlan: null,
      degradedStages: [],
      failureMessages: [],
      durationMs: 300,
      startedAt: '2026-12-16T03:00:02.000Z',
      completedAt: null,
      createdAt: '2026-12-16T03:00:02.000Z',
      updatedAt: '2026-12-16T03:03:00.000Z',
    };

    const conversationStore = new InMemoryConversationStore();
    const incidentStore: IncidentLookupPort = {
      findById: async (id) => (id === paymentIncident.id ? paymentIncident : null),
      list: async (filter) => {
        const items = [paymentIncident].filter((inc) =>
          filter?.serviceName ? inc.serviceName === filter.serviceName : true,
        );
        return { incidents: items, total: items.length };
      },
    };
    const investigationStore = {
      findById: async (id: string) =>
        id === paymentInvestigation.id ? paymentInvestigation : null,
      listByIncidentId: async (incId: string) =>
        incId === paymentIncident.id ? [paymentInvestigation] : [],
      getTimeline: async () => [],
    };

    const hindsightSdk = new InMemoryHindsightSdk();
    const memorySvc = new MemoryService(new HindsightIntegrationClient(hindsightSdk));

    const prom = new PrometheusClient({
      fetchImpl: async (url) => {
        const q = new URL(url).searchParams.get('query') || '';
        const val = q.includes('service_availability')
          ? q.includes('order-service')
            ? '1'
            : '0'
          : q.includes('order-service')
            ? '0.2'
            : '65';
        return new Response(
          JSON.stringify({
            status: 'success',
            data: {
              resultType: 'matrix',
              result: [{ metric: {}, values: [[1765854000, val]] }],
            },
          }),
          { status: 200 },
        );
      },
    });
    const probe = new InfrastructureProbeService(prom, incidentStore);

    // Context-inspecting Groq test double supporting both tool selection and grounded synthesis
    const groqAdapter: GroqSdkAdapter = {
      createChatCompletion: async (req) => {
        const system = req.messages[0]?.content || '';
        const userContent = req.messages[req.messages.length - 1]?.content || '';

        if (system.includes('Summarize this SRE conversation')) {
          return {
            choices: [
              {
                message: {
                  content:
                    'Summary: Discussed Payment Service incident INC-20261216-PAY1 (DB pool exhaustion) and prior verified fixes.',
                },
              },
            ],
          };
        }

        // Tool-selection round
        if (req.tools && req.tools.length > 0) {
          const alreadyRanTools = req.messages.some((m) => m.role === 'tool');
          if (alreadyRanTools) {
            return { choices: [{ message: { content: 'Tool gathering complete', tool_calls: [] } }] };
          }

          const q = userContent.toLowerCase();
          const toolCalls = [];
          if (q.includes('healthy') || q.includes('critical')) {
            toolCalls.push({
              id: 'tc-health',
              type: 'function' as const,
              function: { name: 'get_service_health', arguments: JSON.stringify({}) },
            });
          } else if (q.includes('successful')) {
            toolCalls.push({
              id: 'tc-verified',
              type: 'function' as const,
              function: {
                name: 'get_verified_resolution_history',
                arguments: JSON.stringify({ serviceName: 'payment-service', query: userContent }),
              },
            });
          } else if (q.includes('before') || q.includes('previous')) {
            toolCalls.push({
              id: 'tc-recall',
              type: 'function' as const,
              function: {
                name: 'recall_historical_incidents',
                arguments: JSON.stringify({ query: userContent, affectedService: 'payment-service' }),
              },
            });
          } else {
            toolCalls.push({
              id: 'tc-inv',
              type: 'function' as const,
              function: {
                name: 'get_investigation_status',
                arguments: JSON.stringify({ incidentId: paymentIncident.id }),
              },
            });
          }

          return {
            choices: [{ message: { content: null, tool_calls: toolCalls } }],
          };
        }

        // Final grounded synthesis round
        const ctx = JSON.parse(req.messages[1]?.content || '{}') as {
          currentUserQuestion: string;
          activeIncident: { incidentCode: string; serviceName: string } | null;
          activeInvestigationSummary: { rootCauseSummary: string | null } | null;
          toolResultsByCategory: {
            liveInfrastructureEvidence: Array<{ toolName: string; data?: Record<string, unknown> }>;
            retrievedHistoricalMemory: Array<{ toolName: string; data?: Record<string, unknown> }>;
            confirmedEngineerFeedback: Array<{ toolName: string; data?: Record<string, unknown> }>;
          };
          memoryRetentionUpdate: { memoryRetained: boolean };
        };

        const q = ctx.currentUserQuestion.toLowerCase();
        let answer = '';

        if (ctx.memoryRetentionUpdate.memoryRetained) {
          answer =
            'Noted. I have retained that verified fix for payment-service in Hindsight memory.';
        } else if (q.includes('healthy') || q.includes('critical')) {
          const healthData = ctx.toolResultsByCategory.liveInfrastructureEvidence.find(
            (t) => t.toolName === 'get_service_health',
          )?.data as {
            services?: Array<{ service: string; healthy: boolean | null }>;
            activeCriticalIncidents?: Array<{ incidentCode: string }>;
          } | undefined;
          const orderHealth = healthData?.services?.find((s) => s.service === 'order-service');
          answer = `Order Service healthy=${orderHealth?.healthy}. Active critical incidents: ${healthData?.activeCriticalIncidents?.map((i) => i.incidentCode).join(', ')}.`;
        } else if (q.includes('successful')) {
          const histData = ctx.toolResultsByCategory.confirmedEngineerFeedback[0]?.data as {
            verifiedMemoryResolutions?: Array<{
              incidentId?: string;
              resolution?: string;
              verificationResult: string;
            }>;
          } | undefined;
          const first = histData?.verifiedMemoryResolutions?.[0];
          answer = first
            ? `Yes. The engineer verified the resolution (${first.verificationResult}) for ${first.incidentId}: ${first.resolution}.`
            : 'No verified resolution was found in Hindsight.';
        } else if (q.includes('before') || q.includes('previous')) {
          const memData = ctx.toolResultsByCategory.retrievedHistoricalMemory[0]?.data as {
            verifiedSuccesses?: Array<{ incidentId?: string; resolution?: string }>;
          } | undefined;
          const count = memData?.verifiedSuccesses?.length ?? 0;
          const first = memData?.verifiedSuccesses?.[0];
          answer =
            count > 0
              ? `Yes. Found ${count} previous incident(s) in Hindsight (${first?.incidentId}): ${first?.resolution}.`
              : 'No matching historical experiences were found in Hindsight.';
        } else {
          answer = `Current evidence for ${ctx.activeIncident?.incidentCode}: ${ctx.activeInvestigationSummary?.rootCauseSummary}`;
        }

        return {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  answer,
                  liveInfrastructureEvidence: [],
                  retrievedHistoricalMemory: [],
                  llmInterpretation: answer,
                  confirmedEngineerFeedback: [],
                  referencedSourceIds: [],
                  uncertainties: [],
                }),
              },
            },
          ],
        };
      },
    };

    const engine = new ConversationalIntelligenceService({
      conversations: conversationStore,
      incidents: incidentStore,
      investigations: investigationStore,
      memory: memorySvc,
      probe,
      llm: new GroqLlmService(groqAdapter),
    });

    return { engine, memorySvc, hindsightSdk, conversationStore, paymentIncident };
  }

  it('supports multi-turn follow-up questions using active investigation and Hindsight recall', async () => {
    const { engine, memorySvc, paymentIncident } = buildHarness();

    await memorySvc.retainVerifiedOutcome({
      tenantId: 'acme',
      incidentId: 'inc-prev-pay-1',
      affectedService: 'payment-service',
      incidentCategory: MemoryCategory.DATABASE,
      observedSymptoms: ['Database connection pool exhausted'],
      diagnosticEvidence: ['db_connection_utilization_percent=100%'],
      suspectedRootCause: 'Connection leak',
      confirmedRootCause: 'Unclosed DB connections in checkout handler',
      troubleshootingSteps: ['Checked active DB connections'],
      resolution: 'Closed DB connections in finally block of transaction handler',
      verifiedSuccess: true,
      verifiedBy: 'alice@acme.io',
      timestamp: '2026-12-01T10:00:00.000Z',
    });

    const session = await engine.createSession({
      tenantId: 'acme',
      userId: 'alice@acme.io',
      incidentId: paymentIncident.id,
    });

    // Turn 1: Current incident question
    const turn1 = await engine.sendMessage({
      conversationId: session.id,
      tenantId: 'acme',
      userId: 'alice@acme.io',
      message: 'Why did the Payment Service fail?',
    });
    expect(turn1.assistantMessage.content).toContain('INC-20261216-PAY1');
    expect(turn1.assistantMessage.content).toContain('100%');
    expect(turn1.memoryRetained).toBe(false); // Casual question NOT retained

    // Turn 2: Follow-up historical question without repeating incident or service
    const turn2 = await engine.sendMessage({
      conversationId: session.id,
      tenantId: 'acme',
      userId: 'alice@acme.io',
      message: 'Did we experience this before?',
    });
    expect(turn2.assistantMessage.content).toContain('inc-prev-pay-1');
    expect(turn2.sources.some((s) => s.sourceType === 'HISTORICAL_MEMORY')).toBe(true);

    // Turn 3: Follow-up verification question
    const turn3 = await engine.sendMessage({
      conversationId: session.id,
      tenantId: 'acme',
      userId: 'alice@acme.io',
      message: 'Was the previous resolution successful?',
    });
    expect(turn3.assistantMessage.content).toContain('VERIFIED_SUCCESS');

    // Turn 4: Live infrastructure question
    const turn4 = await engine.sendMessage({
      conversationId: session.id,
      tenantId: 'acme',
      userId: 'alice@acme.io',
      message: 'Is the Order Service healthy? Are there any active critical incidents?',
    });
    expect(turn4.assistantMessage.content).toContain('Order Service healthy=true');
    expect(turn4.assistantMessage.content).toContain('INC-20261216-PAY1');
    expect(turn4.sources.some((s) => s.sourceType === 'LIVE_TELEMETRY')).toBe(true);
  });

  it('restores sessions, summarizes long threads, remembers engineering knowledge across separate sessions, and enforces tenant/user isolation', async () => {
    const { engine, paymentIncident } = buildHarness();

    // Session A (Alice in tenant acme): teaches explicit engineering knowledge + runs 8+ messages to trigger summarization
    const sessionA = await engine.createSession({
      tenantId: 'acme',
      userId: 'alice@acme.io',
      serviceName: 'payment-service',
    });

    const teachTurn = await engine.sendMessage({
      conversationId: sessionA.id,
      tenantId: 'acme',
      userId: 'alice@acme.io',
      message:
        'Remember that the Payment Service connection leak was fixed by closing database connections in the transaction handler.',
    });
    expect(teachTurn.memoryRetained).toBe(true);

    // Add 3 more multi-turn exchanges (total 8 messages) to trigger rolling summary
    for (let i = 0; i < 3; i += 1) {
      await engine.sendMessage({
        conversationId: sessionA.id,
        tenantId: 'acme',
        userId: 'alice@acme.io',
        message: `Why did the Payment Service fail? (check ${i + 1})`,
        incidentId: paymentIncident.id,
      });
    }

    const restoredA = await engine.restoreSession(sessionA.id, {
      tenantId: 'acme',
      userId: 'alice@acme.io',
    });
    expect(restoredA.messages).toHaveLength(8);
    expect(restoredA.conversation.summary).toContain('Summary:');

    // Isolation check: another user or tenant CANNOT restore Alice's session
    await expect(
      engine.restoreSession(sessionA.id, {
        tenantId: 'acme',
        userId: 'bob@acme.io',
      }),
    ).rejects.toThrow(/not found/i);

    await expect(
      engine.restoreSession(sessionA.id, {
        tenantId: 'other-tenant',
        userId: 'alice@acme.io',
      }),
    ).rejects.toThrow(/not found/i);

    // Cross-session recall: Bob starts a BRAND NEW Session B in tenant acme and asks about the previous DB issue
    const sessionB = await engine.createSession({
      tenantId: 'acme',
      userId: 'bob@acme.io',
      serviceName: 'payment-service',
    });
    const crossSessionTurn = await engine.sendMessage({
      conversationId: sessionB.id,
      tenantId: 'acme',
      userId: 'bob@acme.io',
      message: 'What fixed the previous database connection leak on Payment Service?',
    });
    expect(crossSessionTurn.assistantMessage.content).toContain(
      'closing database connections in the transaction handler',
    );

    // Cross-tenant isolation: Carol in beta-corp CANNOT see acme's Hindsight memories
    const sessionC = await engine.createSession({
      tenantId: 'beta-corp',
      userId: 'carol@beta.io',
      serviceName: 'payment-service',
    });
    const isolatedTurn = await engine.sendMessage({
      conversationId: sessionC.id,
      tenantId: 'beta-corp',
      userId: 'carol@beta.io',
      message: 'What fixed the previous database connection leak on Payment Service?',
    });
    expect(isolatedTurn.assistantMessage.content).toContain(
      'No matching historical experiences were found',
    );
  });

  it('exposes /api/v1/conversations REST endpoints cleanly', async () => {
    const store = new InMemoryConversationStore();
    vi.spyOn(conversationRepository, 'createConversation').mockImplementation((i) =>
      store.createConversation(i),
    );
    vi.spyOn(conversationRepository, 'listByScope').mockImplementation((s) =>
      store.listByScope(s),
    );
    vi.spyOn(conversationRepository, 'findById').mockImplementation((id, s) =>
      store.findById(id, s),
    );
    vi.spyOn(conversationRepository, 'getMessages').mockImplementation((id, l) =>
      store.getMessages(id, l),
    );

    const app = createApp();
    const createRes = await request(app)
      .post('/api/v1/conversations')
      .set('X-Tenant-Id', 'acme')
      .set('X-User-Id', 'alice')
      .send({ serviceName: 'order-service', title: 'Order Service Triage' });

    expect(createRes.status).toBe(201);
    const convId = createRes.body.conversation.id as string;

    const listRes = await request(app)
      .get('/api/v1/conversations')
      .set('X-Tenant-Id', 'acme')
      .set('X-User-Id', 'alice');
    expect(listRes.status).toBe(200);
    expect(listRes.body.conversations).toHaveLength(1);

    const restoreRes = await request(app)
      .get(`/api/v1/conversations/${convId}`)
      .set('X-Tenant-Id', 'acme')
      .set('X-User-Id', 'alice');
    expect(restoreRes.status).toBe(200);
    expect(restoreRes.body.conversation.id).toBe(convId);
  });
});
