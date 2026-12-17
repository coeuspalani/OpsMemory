import { randomUUID } from 'crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EngineeringFeedback,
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
  MemoryVerificationResult,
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
import {
  InvestigationStatePatch,
  InvestigationStore,
  ORCHESTRATION_STEP_ORDER,
  investigationRepository,
} from '../../src/db/repositories/investigation.repository';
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
import { LokiClient } from '../../src/integrations/monitoring/loki.client';
import { PrometheusClient } from '../../src/integrations/monitoring/prometheus.client';
import { LearningService } from '../../src/services/learning/learning.service';
import { MemoryService } from '../../src/services/memory/memory.service';

class InMemoryInvestigationStore implements InvestigationStore {
  public readonly investigations = new Map<string, Investigation>();
  public readonly steps = new Map<string, InvestigationStep[]>();
  public readonly feedbacks: EngineeringFeedback[] = [];

  async createOrGetActive(params: {
    incidentId: string;
    tenantId: string;
    triggerSource: 'AUTO' | 'CHAT' | 'MANUAL';
  }): Promise<{ created: boolean; investigation: Investigation; timeline: InvestigationStep[] }> {
    for (const inv of this.investigations.values()) {
      if (
        inv.incidentId === params.incidentId &&
        (inv.status === InvestigationStatus.PENDING ||
          inv.status === InvestigationStatus.RUNNING)
      ) {
        return {
          created: false,
          investigation: inv,
          timeline: this.steps.get(inv.id) ?? [],
        };
      }
    }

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
    const list = this.steps.get(investigationId) ?? [];
    const step = list.find((s) => s.stepType === stepType);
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
    const list = this.steps.get(investigationId) ?? [];
    const step = list.find((s) => s.stepType === stepType);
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
}

class InMemoryIncidentStore implements IncidentStorePort {
  public readonly statusTransitions: IncidentStatus[] = [];
  constructor(public incident: Incident) {}

  async findById(id: string): Promise<Incident | null> {
    return this.incident.id === id ? this.incident : null;
  }

  async updateStatus(
    id: string,
    targetStatus: IncidentStatus,
  ): Promise<Incident> {
    if (this.incident.id === id) {
      this.incident = { ...this.incident, status: targetStatus };
      this.statusTransitions.push(targetStatus);
    }
    return this.incident;
  }
}

class InMemoryHindsightAdapter implements HindsightSdkAdapter {
  public readonly retained: Array<{ bankId: string; content: string; metadata?: Record<string, string> }> = [];
  public failAll = false;

  async createBank(_bankId: string, _config?: HindsightBankConfig): Promise<unknown> {
    if (this.failAll) throw new Error('Hindsight ECONNREFUSED');
    return { ok: true };
  }

  async retain(
    bankId: string,
    content: string,
    options?: HindsightRetainOptions,
  ): Promise<unknown> {
    if (this.failAll) throw new Error('Hindsight ECONNREFUSED');
    this.retained.push({ bankId, content, metadata: options?.metadata });
    return { id: `mem-${this.retained.length}` };
  }

  async recall(
    _bankId: string,
    _query: string,
    _options?: HindsightRecallOptions,
  ): Promise<{ results: HindsightRecallFact[] }> {
    if (this.failAll) throw new Error('Hindsight ECONNREFUSED');
    return { results: [] };
  }

  async reflect(
    _bankId: string,
    _query: string,
    _options?: HindsightReflectOptions,
  ): Promise<{ text: string }> {
    if (this.failAll) throw new Error('Hindsight ECONNREFUSED');
    return { text: '' };
  }
}

function createSampleIncident(): Incident {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    incidentCode: 'INC-20261216-ORCH01',
    externalId: 'grafana:fp-db-exhaustion',
    fingerprint: 'fp-db-exhaustion',
    alertName: 'DatabaseConnectionExhaustion',
    title: 'Database connection pool exhaustion on payment-service',
    description: 'db_connection_utilization_ratio >= 0.85',
    severity: IncidentSeverity.SEV1,
    status: IncidentStatus.OPEN,
    source: IncidentSource.GRAFANA,
    serviceName: 'payment-service',
    environment: 'simulation',
    labels: { alertname: 'DatabaseConnectionExhaustion', service: 'payment-service' },
    annotations: { summary: 'Pool exhaustion on payment-service' },
    occurrenceCount: 1,
    startedAt: '2026-12-16T03:00:00.000Z',
    lastSeenAt: '2026-12-16T03:00:00.000Z',
    resolvedAt: null,
    createdAt: '2026-12-16T03:00:01.000Z',
    updatedAt: '2026-12-16T03:00:01.000Z',
  };
}

function createWorkingGroqAdapter(): GroqSdkAdapter {
  return {
    createChatCompletion: async (req) => {
      const userContent = req.messages[1]?.content || '';
      if (userContent.includes('Perform a calibrated Root Cause Analysis')) {
        return {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  rankedHypotheses: [
                    {
                      rank: 1,
                      title: 'PostgreSQL connection pool saturation in payment-service',
                      explanation:
                        'db_connection_utilization_percent reached 100% with DbPoolExhaustedError in Loki logs.',
                      confidence: {
                        score: 0.78,
                        level: 'HIGH',
                        rationale: 'Corroborated by both Prometheus pool metrics and Loki logs',
                        limitingFactors: [],
                      },
                      supportingEvidence: ['db_connection_utilization_percent = 100%'],
                      contradictingEvidence: [],
                      missingEvidence: [],
                      relatedHistoricalIncidentIds: [],
                      historicalRelevanceAssessment: 'No prior incidents stored yet.',
                    },
                  ],
                  overallConfidence: {
                    score: 0.78,
                    level: 'HIGH',
                    rationale: 'Consistent telemetry across metrics and logs',
                    limitingFactors: [],
                  },
                  supportingEvidence: ['db_connection_utilization_percent = 100%'],
                  contradictingEvidence: [],
                  missingEvidence: [],
                  historicalMemoryReferences: [],
                  uncertaintyAndLimitations: [],
                  analysisSummary: 'Payment service exhausted its bounded DB connection pool.',
                }),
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
                recommendedActions: [
                  {
                    hypothesisRank: 1,
                    title: 'Reset simulated db_exhaustion fault or inspect active pg_stat_activity',
                    actionType: 'DIAGNOSTIC',
                    stepDescription: 'Inspect active faults and connection pool stats via /health.',
                    whyRecommended: 'Confirms pool saturation source before mutating capacity.',
                    riskLevel: 'LOW',
                    risks: ['Read-only probe'],
                    reversible: true,
                    rollbackPlan: 'No state changed',
                    expectedOutcome: 'Confirms pool saturation',
                    verificationChecks: ['curl -s http://localhost:4103/health'],
                  },
                ],
                verificationSteps: ['Verify db_connection_utilization_ratio drops below 0.5'],
                safetyNotices: [],
                uncertaintyAndLimitations: [],
              }),
            },
          },
        ],
      };
    },
  };
}

function createWorkingPrometheus(): PrometheusClient {
  return new PrometheusClient({
    fetchImpl: async (url) => {
      const q = new URL(url).searchParams.get('query') || '';
      const val = q.includes('db_connection_utilization_ratio')
        ? '100'
        : q.includes('service_availability')
          ? '0'
          : '10';
      return new Response(
        JSON.stringify({
          status: 'success',
          data: {
            resultType: 'matrix',
            result: [{ metric: { service: 'payment-service' }, values: [[1765854000, val]] }],
          },
        }),
        { status: 200 },
      );
    },
  });
}

function createWorkingLoki(): LokiClient {
  return new LokiClient({
    fetchImpl: async () =>
      new Response(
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
      ),
  });
}

describe('Central Agent Orchestrator Integration Tests', () => {
  beforeEach(() => {
    process.env.DATABASE_URL = 'postgresql://opsmemory:pass@localhost:5432/opsmemory';
    process.env.PROMETHEUS_URL = 'http://prometheus:9090';
    process.env.LOKI_URL = 'http://loki:3100';
    process.env.HINDSIGHT_API_URL = 'http://localhost:8888';
    process.env.GROQ_API_KEY = 'gsk_test_dummy';
    process.env.NODE_ENV = 'test';
    resetEnvConfigCache();
  });

  it('executes complete investigation -> engineer feedback -> Hindsight learning lifecycle', async () => {
    const incidentStore = new InMemoryIncidentStore(createSampleIncident());
    const investigationStore = new InMemoryInvestigationStore();
    const hindsightSdk = new InMemoryHindsightAdapter();
    const memorySvc = new MemoryService(new HindsightIntegrationClient(hindsightSdk));
    const groqSvc = new GroqLlmService(createWorkingGroqAdapter());

    const orchestrator = new AgentOrchestrator({
      diagnostic: new DiagnosticAgent(createWorkingPrometheus(), createWorkingLoki()),
      memoryRetrieval: new MemoryRetrievalAgent(memorySvc),
      rca: new RootCauseAnalysisAgent(groqSvc),
      resolution: new ResolutionAgent(groqSvc),
      learning: new LearningService(memorySvc, investigationStore, {
        appendHistoryEvent: async () => {},
      }),
      investigationStore,
      incidentStore,
    });

    const result = await orchestrator.investigateIncident({
      incidentId: incidentStore.incident.id,
      tenantId: 'acme',
      triggerSource: 'AUTO',
    });

    expect(result.deduplicated).toBe(false);
    expect(result.investigation.status).toBe(InvestigationStatus.AWAITING_ENGINEER_FEEDBACK);
    expect(result.investigation.degradedStages).toEqual([]);
    expect(result.timeline.map((s) => `${s.stepType}:${s.status}`)).toEqual([
      'DIAGNOSTIC:SUCCEEDED',
      'MEMORY_RECALL:SUCCEEDED',
      'ROOT_CAUSE_ANALYSIS:SUCCEEDED',
      'RESOLUTION_PLANNING:SUCCEEDED',
      'LEARNING_RETENTION:PENDING',
    ]);
    expect(incidentStore.statusTransitions).toEqual([
      IncidentStatus.INVESTIGATING,
      IncidentStatus.ANALYSIS_COMPLETED,
      IncidentStatus.AWAITING_ENGINEER_FEEDBACK,
    ]);

    // Submit verified engineer feedback -> updates Hindsight and closes lifecycle
    const feedbackRes = await orchestrator.submitFeedbackAndLearn(
      result.investigation.id,
      {
        verdict: FeedbackVerdict.VERIFIED_ACCURATE,
        verifiedSuccess: true,
        verifiedRootCause: 'Database connection pool exhaustion caused by unclosed connections',
        resolutionNotes: 'Reset pool saturation and increased DB_POOL_MAX to 25',
        troubleshootingSteps: ['Inspected /health and Prometheus db_connection_utilization_ratio'],
        submittedBy: 'alice@acme.io',
      },
    );

    expect(feedbackRes.investigation.status).toBe(InvestigationStatus.COMPLETED);
    expect(feedbackRes.feedback.syncedToMemory).toBe(true);
    expect(incidentStore.incident.status).toBe(IncidentStatus.RESOLVED);
    expect(hindsightSdk.retained).toHaveLength(1);
    expect(hindsightSdk.retained[0]?.metadata?.verificationResult).toBe(
      MemoryVerificationResult.VERIFIED_SUCCESS,
    );
  });

  it('prevents duplicate concurrent and active investigations for the same incident', async () => {
    const incidentStore = new InMemoryIncidentStore(createSampleIncident());
    const investigationStore = new InMemoryInvestigationStore();
    const hindsightSdk = new InMemoryHindsightAdapter();
    const memorySvc = new MemoryService(new HindsightIntegrationClient(hindsightSdk));
    const groqSvc = new GroqLlmService(createWorkingGroqAdapter());

    const diag = new DiagnosticAgent(createWorkingPrometheus(), createWorkingLoki());
    const diagSpy = vi.spyOn(diag, 'diagnoseFromIncidentRecord');

    const orchestrator = new AgentOrchestrator({
      diagnostic: diag,
      memoryRetrieval: new MemoryRetrievalAgent(memorySvc),
      rca: new RootCauseAnalysisAgent(groqSvc),
      resolution: new ResolutionAgent(groqSvc),
      learning: new LearningService(memorySvc, investigationStore, {
        appendHistoryEvent: async () => {},
      }),
      investigationStore,
      incidentStore,
    });

    const [first, second] = await Promise.all([
      orchestrator.investigateIncident({ incidentId: incidentStore.incident.id }),
      orchestrator.investigateIncident({ incidentId: incidentStore.incident.id }),
    ]);

    expect(diagSpy).toHaveBeenCalledTimes(1);
    expect(first.investigation.id).toBe(second.investigation.id);
    expect(second.deduplicated).toBe(true);
  });

  it('resumes interrupted investigation without re-running already succeeded stages', async () => {
    const incidentStore = new InMemoryIncidentStore({
      ...createSampleIncident(),
      status: IncidentStatus.INVESTIGATING,
    });
    const investigationStore = new InMemoryInvestigationStore();
    const hindsightSdk = new InMemoryHindsightAdapter();
    const memorySvc = new MemoryService(new HindsightIntegrationClient(hindsightSdk));
    const groqSvc = new GroqLlmService(createWorkingGroqAdapter());

    const diag = new DiagnosticAgent(createWorkingPrometheus(), createWorkingLoki());
    const memAgent = new MemoryRetrievalAgent(memorySvc);
    const diagSpy = vi.spyOn(diag, 'diagnoseFromIncidentRecord');
    const memSpy = vi.spyOn(memAgent, 'retrieveRelevantMemories');

    // Seed partially completed investigation (interrupted after MEMORY_RECALL)
    const { investigation } = await investigationStore.createOrGetActive({
      incidentId: incidentStore.incident.id,
      tenantId: 'acme',
      triggerSource: 'AUTO',
    });

    const preDiag = await diag.diagnoseFromIncidentRecord(incidentStore.incident, investigation.id);
    const preMem = await memAgent.retrieveRelevantMemories({
      tenantId: 'acme',
      investigationId: investigation.id,
      incident: incidentStore.incident,
      diagnosticResult: preDiag,
    });
    diagSpy.mockClear();
    memSpy.mockClear();

    await investigationStore.completeStep(investigation.id, InvestigationStepType.DIAGNOSTIC, {
      status: InvestigationStepStatus.SUCCEEDED,
      summary: 'Completed prior to restart',
      payload: preDiag as unknown as Record<string, unknown>,
      errorMessage: null,
      durationMs: 120,
      attemptCount: 1,
    });
    await investigationStore.completeStep(investigation.id, InvestigationStepType.MEMORY_RECALL, {
      status: InvestigationStepStatus.SUCCEEDED,
      summary: 'Completed prior to restart',
      payload: preMem as unknown as Record<string, unknown>,
      errorMessage: null,
      durationMs: 80,
      attemptCount: 1,
    });
    await investigationStore.updateInvestigationState(investigation.id, {
      diagnosticResult: preDiag,
      memoryRetrievalResult: preMem,
    });

    const orchestrator = new AgentOrchestrator({
      diagnostic: diag,
      memoryRetrieval: memAgent,
      rca: new RootCauseAnalysisAgent(groqSvc),
      resolution: new ResolutionAgent(groqSvc),
      learning: new LearningService(memorySvc, investigationStore, {
        appendHistoryEvent: async () => {},
      }),
      investigationStore,
      incidentStore,
    });

    const resumed = await orchestrator.resumeInvestigation(investigation.id);

    expect(resumed.resumed).toBe(true);
    expect(diagSpy).not.toHaveBeenCalled();
    expect(memSpy).not.toHaveBeenCalled();
    expect(resumed.investigation.status).toBe(InvestigationStatus.AWAITING_ENGINEER_FEEDBACK);
    expect(resumed.timeline.find((s) => s.stepType === InvestigationStepType.ROOT_CAUSE_ANALYSIS)?.status).toBe(
      InvestigationStepStatus.SUCCEEDED,
    );
    expect(resumed.timeline.find((s) => s.stepType === InvestigationStepType.RESOLUTION_PLANNING)?.status).toBe(
      InvestigationStepStatus.SUCCEEDED,
    );
  });

  it('handles Prometheus, Loki, Hindsight, and Groq failures explicitly without silently skipping or fabricating diagnosis', async () => {
    const incidentStore = new InMemoryIncidentStore(createSampleIncident());
    const investigationStore = new InMemoryInvestigationStore();

    const failingProm = new PrometheusClient({
      fetchImpl: async () => new Response('Prometheus down', { status: 503 }),
    });
    const failingLoki = new LokiClient({
      fetchImpl: async () => {
        throw new Error('Loki ECONNREFUSED');
      },
    });
    const hindsightSdk = new InMemoryHindsightAdapter();
    hindsightSdk.failAll = true;
    const memorySvc = new MemoryService(new HindsightIntegrationClient(hindsightSdk));

    const failingGroq = new GroqLlmService({
      createChatCompletion: async () => {
        throw new Error('Groq API 503');
      },
    });

    const orchestrator = new AgentOrchestrator({
      diagnostic: new DiagnosticAgent(failingProm, failingLoki),
      memoryRetrieval: new MemoryRetrievalAgent(memorySvc),
      rca: new RootCauseAnalysisAgent(failingGroq),
      resolution: new ResolutionAgent(failingGroq),
      learning: new LearningService(memorySvc, investigationStore),
      investigationStore,
      incidentStore,
    });

    const result = await orchestrator.investigateIncident({
      incidentId: incidentStore.incident.id,
      tenantId: 'acme',
    });

    expect(result.investigation.degradedStages).toEqual(
      expect.arrayContaining([
        InvestigationStepType.DIAGNOSTIC,
        InvestigationStepType.MEMORY_RECALL,
        InvestigationStepType.ROOT_CAUSE_ANALYSIS,
        InvestigationStepType.RESOLUTION_PLANNING,
      ]),
    );
    expect(result.investigation.failureMessages.join(' | ')).toContain('Prometheus metrics unavailable');
    expect(result.investigation.failureMessages.join(' | ')).toContain('Loki logs unavailable');
    expect(result.investigation.failureMessages.join(' | ')).toContain('Hindsight unavailable');
    expect(result.investigation.failureMessages.join(' | ')).toContain('Groq RCA unavailable');
    expect(result.investigation.rcaResult?.degraded).toBe(true);
    expect(result.investigation.rcaResult?.overallConfidence.level).toBe('LOW');

    const diagStep = result.timeline.find((s) => s.stepType === InvestigationStepType.DIAGNOSTIC);
    expect(diagStep?.status).toBe(InvestigationStepStatus.FAILED);
    expect(diagStep?.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('GET /api/v1/investigations/:id returns persisted investigation and timeline', async () => {
    const invId = '22222222-2222-4222-8222-222222222222';
    const store = new InMemoryInvestigationStore();
    const now = new Date().toISOString();
    store.investigations.set(invId, {
      id: invId,
      incidentId: '11111111-1111-4111-8111-111111111111',
      tenantId: 'default',
      status: InvestigationStatus.AWAITING_ENGINEER_FEEDBACK,
      triggerSource: 'AUTO',
      hypothesis: 'Pool exhausted',
      rootCauseSummary: 'Pool exhausted',
      confidenceScore: 0.78,
      recommendedActions: ['Inspect /health'],
      memoryReferences: [],
      diagnosticResult: null,
      memoryRetrievalResult: null,
      rcaResult: null,
      resolutionPlan: null,
      degradedStages: [],
      failureMessages: [],
      durationMs: 250,
      startedAt: now,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    vi.spyOn(investigationRepository, 'findById').mockImplementation((id) => store.findById(id));
    vi.spyOn(investigationRepository, 'getTimeline').mockResolvedValue([]);
    vi.spyOn(investigationRepository, 'listFeedbackByInvestigationId').mockResolvedValue([]);

    const app = createApp();
    const res = await request(app).get(`/api/v1/investigations/${invId}`);

    expect(res.status).toBe(200);
    expect(res.body.investigation.id).toBe(invId);
    expect(Array.isArray(res.body.timeline)).toBe(true);
  });
});
