import { randomUUID } from 'crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Conversation,
  ConversationMessage,
  ConversationMessageRole,
  FeedbackVerdict,
  Incident,
  IncidentSeverity,
  IncidentSource,
  IncidentStatus,
  Investigation,
  InvestigationStatus,
  MemoryVerificationResult,
  RootCauseDecision,
} from '@opsmemory/shared';
import { resetEnvConfigCache } from '../../src/config/env';
import {
  ConversationContextPatch,
  ConversationStore,
} from '../../src/db/repositories/conversation.repository';
import { GroqLlmService, GroqSdkAdapter } from '../../src/integrations/groq/groq.client';
import { LokiClient } from '../../src/integrations/monitoring/loki.client';
import { PrometheusClient } from '../../src/integrations/monitoring/prometheus.client';
import { ChatbotToolExecutor } from '../../src/services/chat/chatbot-tools';
import { ConversationalIntelligenceService } from '../../src/services/chat/conversational-intelligence.service';
import { InfrastructureProbeService } from '../../src/services/chat/infrastructure-probe.service';
import { OpsMemoryEngine } from '../../src/services/memory/memory.service';

class MemoryConvStore implements ConversationStore {
  private readonly conversations = new Map<string, Conversation>();
  private readonly messages = new Map<string, ConversationMessage[]>();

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

  async findById(id: string): Promise<Conversation | null> {
    return this.conversations.get(id) ?? null;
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

  async getMessages(conversationId: string): Promise<ConversationMessage[]> {
    return this.messages.get(conversationId) ?? [];
  }

  async updateContext(id: string, patch: ConversationContextPatch): Promise<Conversation> {
    const cur = this.conversations.get(id)!;
    const next = { ...cur, ...patch, updatedAt: new Date().toISOString() };
    this.conversations.set(id, next);
    return next;
  }
}

describe('Chatbot Controlled Tool-Calling Multi-Tool Workflows', () => {
  const INC_ID = '11111111-1111-4111-8111-111111111111';
  const INV_ID = '22222222-2222-4222-8222-222222222222';

  beforeEach(() => {
    process.env.DATABASE_URL = 'postgresql://opsmemory:pass@localhost:5432/opsmemory';
    process.env.PROMETHEUS_URL = 'http://prometheus:9090';
    process.env.LOKI_URL = 'http://loki:3100';
    process.env.GROQ_API_KEY = 'gsk_test_dummy';
    resetEnvConfigCache();
  });

  function setupWorkflow(options: {
    groqAdapter: GroqSdkAdapter;
    lokiShouldFail?: boolean;
  }) {
    const incident: Incident = {
      id: INC_ID,
      incidentCode: 'INC-20261216-TOOL1',
      externalId: 'grafana:tool1',
      fingerprint: 'tool1',
      alertName: 'DatabaseConnectionExhaustion',
      title: 'Payment Service connection exhaustion',
      description: 'Pool saturated',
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

    const investigation: Investigation = {
      id: INV_ID,
      incidentId: INC_ID,
      tenantId: 'acme',
      status: InvestigationStatus.AWAITING_ENGINEER_FEEDBACK,
      triggerSource: 'AUTO',
      hypothesis: 'Pool saturated',
      rootCauseSummary: 'DB pool at 100%',
      confidenceScore: 0.85,
      recommendedActions: ['Reset pool'],
      memoryReferences: ['inc-hist-9'],
      diagnosticResult: null,
      memoryRetrievalResult: null,
      rcaResult: null,
      resolutionPlan: null,
      degradedStages: [],
      failureMessages: [],
      durationMs: 200,
      startedAt: '2026-12-16T03:00:02.000Z',
      completedAt: null,
      createdAt: '2026-12-16T03:00:02.000Z',
      updatedAt: '2026-12-16T03:00:05.000Z',
    };

    const incidentsPort = {
      findById: async (id: string) => (id === INC_ID ? incident : null),
      list: async () => ({ incidents: [incident], total: 1 }),
    };

    const investigationsPort = {
      findById: async (id: string) => (id === INV_ID ? investigation : null),
      listByIncidentId: async (id: string) => (id === INC_ID ? [investigation] : []),
      getTimeline: async () => [],
      listVerifiedFeedback: async () => [
        {
          id: 'fb-99',
          tenantId: 'acme',
          incidentId: INC_ID,
          investigationId: INV_ID,
          verdict: FeedbackVerdict.VERIFIED_ACCURATE,
          rootCauseDecision: RootCauseDecision.CONFIRMED,
          proposedRootCause: 'Missing connection release in transaction',
          verifiedSuccess: true,
          verifiedRootCause: 'Missing connection release in transaction',
          attemptedResolution: null,
          resolutionNotes: 'Added finally { client.release() }',
          additionalObservations: [],
          submittedBy: 'alice@acme.io',
          syncedToMemory: true,
          memoryDegraded: false,
          memoryStatus: 'RETAINED',
          memoryIdempotencyKey: 'key-99',
          correctedAt: null,
          createdAt: '2026-12-16T03:04:00.000Z',
          updatedAt: '2026-12-16T03:04:00.000Z',
        },
      ],
    };

    const prom = new PrometheusClient({
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            status: 'success',
            data: {
              resultType: 'matrix',
              result: [{ metric: { service: 'payment-service' }, values: [[1765854000, '100']] }],
            },
          }),
          { status: 200 },
        ),
    });

    const loki = new LokiClient({
      fetchImpl: async () => {
        if (options.lokiShouldFail) {
          throw new Error('Loki ECONNREFUSED');
        }
        return new Response(
          JSON.stringify({
            status: 'success',
            data: {
              resultType: 'streams',
              result: [
                {
                  stream: { service: 'payment-service', level: 'error' },
                  values: [
                    [
                      '1765854000000000000',
                      JSON.stringify({
                        timestamp: '2026-12-16T03:00:10.000Z',
                        level: 'error',
                        service: 'payment-service',
                        message: 'DbPoolExhaustedError: all 10 connections in use',
                      }),
                    ],
                  ],
                },
              ],
            },
          }),
          { status: 200 },
        );
      },
    });

    const memory: OpsMemoryEngine = {
      retainExperience: vi.fn(),
      reflectOnPatterns: vi.fn(),
      recallRelevantMemories: vi.fn().mockResolvedValue({
        bankId: 'opsmemory-tenant-acme',
        degraded: false,
        memories: [
          {
            id: 'mem-9',
            text: 'Prior connection leak on payment-service',
            score: 0.91,
            factType: 'experience',
            incidentId: 'inc-hist-9',
            affectedService: 'payment-service',
            verificationResult: MemoryVerificationResult.VERIFIED_SUCCESS,
            confirmedRootCause: 'Connection leak',
            resolution: 'Released connection in finally block',
            occurredAt: '2026-12-01T00:00:00.000Z',
            tags: [],
            metadata: {},
          },
        ],
        verifiedSuccesses: [
          {
            id: 'mem-9',
            text: 'Prior connection leak on payment-service',
            score: 0.91,
            factType: 'experience',
            incidentId: 'inc-hist-9',
            affectedService: 'payment-service',
            verificationResult: MemoryVerificationResult.VERIFIED_SUCCESS,
            confirmedRootCause: 'Connection leak',
            resolution: 'Released connection in finally block',
            occurredAt: '2026-12-01T00:00:00.000Z',
            tags: [],
            metadata: {},
          },
        ],
        unsuccessfulAttempts: [],
        unverifiedHypotheses: [],
      }),
    };

    const probe = new InfrastructureProbeService(prom, incidentsPort);
    const toolExecutor = new ChatbotToolExecutor({
      incidents: incidentsPort,
      investigations: investigationsPort,
      prometheus: prom,
      loki,
      memory,
      probe,
    });

    const service = new ConversationalIntelligenceService({
      conversations: new MemoryConvStore(),
      incidents: incidentsPort,
      investigations: investigationsPort,
      memory,
      probe,
      llm: new GroqLlmService(options.groqAdapter),
      toolExecutor,
    });

    return { service };
  }

  it('executes multi-tool workflow (Prometheus + Loki + Hindsight + Feedback) and preserves 4 epistemic categories', async () => {
    const groqAdapter: GroqSdkAdapter = {
      createChatCompletion: async (req) => {
        if (req.tools && req.tools.length > 0) {
          const toolResponsesCount = req.messages.filter((m) => m.role === 'tool').length;
          if (toolResponsesCount === 0) {
            return {
              choices: [
                {
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: 'c1',
                        type: 'function',
                        function: {
                          name: 'query_prometheus_metrics',
                          arguments: JSON.stringify({ service: 'payment-service', metric: 'db_pool' }),
                        },
                      },
                      {
                        id: 'c2',
                        type: 'function',
                        function: {
                          name: 'query_loki_logs',
                          arguments: JSON.stringify({ service: 'payment-service', level: 'error' }),
                        },
                      },
                    ],
                  },
                },
              ],
            };
          }
          if (toolResponsesCount === 2) {
            return {
              choices: [
                {
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: 'c3',
                        type: 'function',
                        function: {
                          name: 'recall_historical_incidents',
                          arguments: JSON.stringify({
                            query: 'payment-service db pool exhausted',
                            affectedService: 'payment-service',
                          }),
                        },
                      },
                      {
                        id: 'c4',
                        type: 'function',
                        function: {
                          name: 'get_verified_resolution_history',
                          arguments: JSON.stringify({ serviceName: 'payment-service' }),
                        },
                      },
                    ],
                  },
                },
              ],
            };
          }
          return { choices: [{ message: { content: 'Done gathering', tool_calls: [] } }] };
        }

        return {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  answer:
                    'Live Prometheus metrics show payment-service db_pool at 100% (INC-20261216-TOOL1), Loki shows DbPoolExhaustedError, and Hindsight recalls inc-hist-9.',
                  liveInfrastructureEvidence: ['Prometheus db_pool=100%', 'Loki DbPoolExhaustedError'],
                  retrievedHistoricalMemory: ['Hindsight inc-hist-9: connection leak'],
                  llmInterpretation: 'Current incident matches historical connection leak pattern.',
                  confirmedEngineerFeedback: ['fb-99: Added finally { client.release() } (VERIFIED_ACCURATE)'],
                  referencedSourceIds: [INC_ID, INV_ID, 'inc-hist-9'],
                  uncertainties: [],
                }),
              },
            },
          ],
        };
      },
    };

    const { service } = setupWorkflow({ groqAdapter });
    const session = await service.createSession({
      tenantId: 'acme',
      userId: 'alice@acme.io',
      incidentId: INC_ID,
    });

    const turn = await service.sendMessage({
      conversationId: session.id,
      tenantId: 'acme',
      userId: 'alice@acme.io',
      message: 'Check live metrics and logs for Payment Service and compare with verified past resolutions.',
    });

    expect(turn.toolExecutions).toHaveLength(4);
    expect(turn.toolExecutions.map((t) => t.toolName)).toEqual([
      'query_prometheus_metrics',
      'query_loki_logs',
      'recall_historical_incidents',
      'get_verified_resolution_history',
    ]);
    expect(turn.epistemicBreakdown.liveInfrastructureEvidence).toContain('Prometheus db_pool=100%');
    expect(turn.epistemicBreakdown.retrievedHistoricalMemory).toContain('Hindsight inc-hist-9: connection leak');
    expect(turn.epistemicBreakdown.confirmedEngineerFeedback[0]).toContain('VERIFIED_ACCURATE');
    expect(turn.epistemicBreakdown.llmInterpretation).toContain('matches historical');
  });

  it('prevents unlimited tool-calling loops and ignores unnecessary tools for casual messages', async () => {
    let infiniteLoopRequests = 0;
    const groqAdapter: GroqSdkAdapter = {
      createChatCompletion: async (req) => {
        if (req.tools && req.tools.length > 0) {
          infiniteLoopRequests += 1;
          return {
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: `loop-${infiniteLoopRequests}`,
                      type: 'function',
                      // Try calling a slightly varying argument each round to test MAX_TOOL_ROUNDS = 3
                      function: {
                        name: 'get_active_incidents',
                        arguments: JSON.stringify({ limit: infiniteLoopRequests }),
                      },
                    },
                  ],
                },
              },
            ],
          };
        }

        return {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  answer: 'Bounded tool results collected.',
                  liveInfrastructureEvidence: ['Active incident INC-20261216-TOOL1'],
                  retrievedHistoricalMemory: [],
                  llmInterpretation: 'Single active incident.',
                  confirmedEngineerFeedback: [],
                  referencedSourceIds: [INC_ID],
                  uncertainties: [],
                }),
              },
            },
          ],
        };
      },
    };

    const { service } = setupWorkflow({ groqAdapter });
    const session = await service.createSession({
      tenantId: 'acme',
      userId: 'alice@acme.io',
    });

    // 1. Casual greeting invokes ZERO tools
    const casualTurn = await service.sendMessage({
      conversationId: session.id,
      tenantId: 'acme',
      userId: 'alice@acme.io',
      message: 'Thanks!',
    });
    expect(casualTurn.toolExecutions).toHaveLength(0);

    // 2. Looping LLM is capped cleanly at MAX_TOOL_ROUNDS = 3
    const loopTurn = await service.sendMessage({
      conversationId: session.id,
      tenantId: 'acme',
      userId: 'alice@acme.io',
      message: 'Are there any active incidents?',
    });
    expect(infiniteLoopRequests).toBe(3);
    expect(loopTurn.toolExecutions).toHaveLength(3);
  });

  it('isolates individual tool failures (Loki down while Prometheus succeeds) without crashing the response', async () => {
    const groqAdapter: GroqSdkAdapter = {
      createChatCompletion: async (req) => {
        if (req.tools && req.tools.length > 0) {
          const ran = req.messages.some((m) => m.role === 'tool');
          if (!ran) {
            return {
              choices: [
                {
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: 'p1',
                        type: 'function',
                        function: {
                          name: 'query_prometheus_metrics',
                          arguments: JSON.stringify({ service: 'payment-service', metric: 'db_pool' }),
                        },
                      },
                      {
                        id: 'l1',
                        type: 'function',
                        function: {
                          name: 'query_loki_logs',
                          arguments: JSON.stringify({ service: 'payment-service', level: 'error' }),
                        },
                      },
                    ],
                  },
                },
              ],
            };
          }
          return { choices: [{ message: { content: 'Done', tool_calls: [] } }] };
        }

        return {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  answer:
                    'Prometheus db_pool is 100%, while Loki logs could not be retrieved (Loki ECONNREFUSED).',
                  liveInfrastructureEvidence: ['Prometheus db_pool=100%'],
                  retrievedHistoricalMemory: [],
                  llmInterpretation: 'DB pool saturation confirmed via Prometheus; logs unavailable.',
                  confirmedEngineerFeedback: [],
                  referencedSourceIds: [INC_ID],
                  uncertainties: ['Loki logs unavailable: Loki ECONNREFUSED'],
                }),
              },
            },
          ],
        };
      },
    };

    const { service } = setupWorkflow({ groqAdapter, lokiShouldFail: true });
    const session = await service.createSession({
      tenantId: 'acme',
      userId: 'alice@acme.io',
      incidentId: INC_ID,
    });

    const turn = await service.sendMessage({
      conversationId: session.id,
      tenantId: 'acme',
      userId: 'alice@acme.io',
      message: 'What metrics and logs support the Payment Service diagnosis?',
    });

    expect(turn.toolExecutions.find((t) => t.toolName === 'query_prometheus_metrics')?.status).toBe(
      'succeeded',
    );
    expect(turn.toolExecutions.find((t) => t.toolName === 'query_loki_logs')?.status).toBe(
      'failed',
    );
    expect(turn.degradedSources).toContain('tool:query_loki_logs:failed');
    expect(turn.assistantMessage.content).toContain('100%');
  });
});
