import { randomUUID } from 'crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  EngineeringFeedback,
  FeedbackMemoryStatus,
  FeedbackVerdict,
  Incident,
  IncidentHistoryEventType,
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
import { resetEnvConfigCache } from '../../src/config/env';
import {
  InvestigationStatePatch,
  InvestigationStore,
  ORCHESTRATION_STEP_ORDER,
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
import {
  IncidentHistoryWriterPort,
  LearningService,
} from '../../src/services/learning/learning.service';
import { MemoryService } from '../../src/services/memory/memory.service';

class LearningLoopInvestigationStore implements InvestigationStore {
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
    const inv: Investigation = {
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
    this.investigations.set(id, inv);
    const timeline = ORCHESTRATION_STEP_ORDER.map((stepType) => ({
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
    return { created: true, investigation: inv, timeline };
  }

  async findById(id: string) {
    return this.investigations.get(id) ?? null;
  }

  async listByIncidentId(incidentId: string) {
    return Array.from(this.investigations.values()).filter(
      (i) => i.incidentId === incidentId,
    );
  }

  async getTimeline(id: string) {
    return (this.steps.get(id) ?? []).map((s) => ({ ...s }));
  }

  async markStepInProgress(
    investigationId: string,
    stepType: InvestigationStepType,
    attemptCount: number,
  ) {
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
  ) {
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

  async updateInvestigationState(id: string, patch: InvestigationStatePatch) {
    const cur = this.investigations.get(id)!;
    const next = { ...cur, ...patch, updatedAt: new Date().toISOString() };
    this.investigations.set(id, next);
    return next;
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

  async findFeedbackByIdempotencyKey(tenantId: string, key: string) {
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

class InMemoryHindsightSdk implements HindsightSdkAdapter {
  public readonly records: Array<HindsightRecallFact & { bankId: string }> = [];

  async createBank(_bankId: string, _config?: HindsightBankConfig) {
    return { ok: true };
  }

  async retain(
    bankId: string,
    content: string,
    options?: HindsightRetainOptions,
  ) {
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

describe('Continuous Learning Loop: Corrected Incident Remembered & Retrieved', () => {
  beforeEach(() => {
    process.env.DATABASE_URL = 'postgresql://opsmemory:pass@localhost:5432/opsmemory';
    process.env.PROMETHEUS_URL = 'http://prometheus:9090';
    process.env.LOKI_URL = 'http://loki:3100';
    process.env.HINDSIGHT_API_URL = 'http://localhost:8888';
    process.env.HINDSIGHT_RECALL_MIN_SCORE = '0.15';
    process.env.GROQ_API_KEY = 'gsk_test_dummy';
    resetEnvConfigCache();
  });

  it('preserves rejected AI hypothesis, records timestamped correction & unsuccessful fix, and retrieves corrected experience in future similar incident', async () => {
    const incident1Id = '11111111-1111-4111-8111-111111111111';
    const incident2Id = '22222222-2222-4222-8222-222222222222';

    const incidentsMap = new Map<string, Incident>([
      [
        incident1Id,
        {
          id: incident1Id,
          incidentCode: 'INC-20261216-LOOP1',
          externalId: 'grafana:loop1',
          fingerprint: 'loop1',
          alertName: 'HighHttp5xxErrorRate',
          title: 'Payment Service 5xx error spike',
          description: 'HTTP 500 errors elevated on payment-service',
          severity: IncidentSeverity.SEV1,
          status: IncidentStatus.OPEN,
          source: IncidentSource.GRAFANA,
          serviceName: 'payment-service',
          environment: 'simulation',
          labels: { service: 'payment-service' },
          annotations: {},
          occurrenceCount: 1,
          startedAt: '2026-12-16T01:00:00.000Z',
          lastSeenAt: '2026-12-16T01:00:00.000Z',
          resolvedAt: null,
          createdAt: '2026-12-16T01:00:01.000Z',
          updatedAt: '2026-12-16T01:00:01.000Z',
        },
      ],
      [
        incident2Id,
        {
          id: incident2Id,
          incidentCode: 'INC-20261216-LOOP2',
          externalId: 'grafana:loop2',
          fingerprint: 'loop2',
          alertName: 'HighHttp5xxErrorRate',
          title: 'Payment Service 5xx error spike recurrence',
          description: 'HTTP 500 errors elevated again on payment-service',
          severity: IncidentSeverity.SEV1,
          status: IncidentStatus.OPEN,
          source: IncidentSource.GRAFANA,
          serviceName: 'payment-service',
          environment: 'simulation',
          labels: { service: 'payment-service' },
          annotations: {},
          occurrenceCount: 1,
          startedAt: '2026-12-16T03:15:00.000Z',
          lastSeenAt: '2026-12-16T03:15:00.000Z',
          resolvedAt: null,
          createdAt: '2026-12-16T03:15:01.000Z',
          updatedAt: '2026-12-16T03:15:01.000Z',
        },
      ],
    ]);

    const historyLog: Array<{ incidentId: string; eventType: IncidentHistoryEventType; message: string }> = [];
    const incidentStore: IncidentStorePort = {
      findById: async (id) => incidentsMap.get(id) ?? null,
      updateStatus: async (id, status) => {
        const cur = incidentsMap.get(id)!;
        const next = { ...cur, status };
        incidentsMap.set(id, next);
        return next;
      },
    };
    const historyWriter: IncidentHistoryWriterPort = {
      appendHistoryEvent: async (evt) => {
        historyLog.push({
          incidentId: evt.incidentId,
          eventType: evt.eventType,
          message: evt.message,
        });
      },
    };

    const invStore = new LearningLoopInvestigationStore();
    const hindsightSdk = new InMemoryHindsightSdk();
    const memorySvc = new MemoryService(new HindsightIntegrationClient(hindsightSdk));

    const prom = new PrometheusClient({
      fetchImpl: async (url) => {
        const q = new URL(url).searchParams.get('query') || '';
        const val = q.includes('http_errors_total')
          ? '62'
          : q.includes('db_connection_utilization_ratio')
            ? '95'
            : q.includes('service_availability')
              ? '1'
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

    const loki = new LokiClient({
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
                        timestamp: '2026-12-16T03:15:10.000Z',
                        level: 'error',
                        service: 'payment-service',
                        message: 'DbPoolExhaustedError: transaction failed to release client',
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

    let rcaInvocation = 0;
    const groqAdapter: GroqSdkAdapter = {
      createChatCompletion: async (req) => {
        const userContent = req.messages[1]?.content || '';
        if (userContent.includes('Perform a calibrated Root Cause Analysis')) {
          rcaInvocation += 1;
          const parsed = JSON.parse(
            userContent.split('ONLY the JSON evidence below:\n\n')[1] || '{}',
          ) as {
            historicalMemories?: {
              verifiedResolutions?: Array<{ confirmedRootCause?: string }>;
            };
          };

          const recalledCause =
            parsed.historicalMemories?.verifiedResolutions?.[0]?.confirmedRootCause;

          // First incident: AI makes a wrong initial guess ("CPU throttling").
          // Second incident: AI uses recalled corrected memory from Hindsight!
          const title =
            rcaInvocation === 1
              ? 'AI Initial Guess: CPU throttling during payment surge'
              : `Informed by verified memory: ${recalledCause ?? 'Unknown'}`;

          return {
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    rankedHypotheses: [
                      {
                        rank: 1,
                        title,
                        explanation:
                          rcaInvocation === 1
                            ? 'Suspected CPU saturation.'
                            : `Previous corrected incident confirmed: ${recalledCause}`,
                        confidence: {
                          score: rcaInvocation === 1 ? 0.55 : 0.88,
                          level: rcaInvocation === 1 ? 'MEDIUM' : 'HIGH',
                          rationale: 'Telemetry + memory assessment',
                          limitingFactors: [],
                        },
                        supportingEvidence: ['http_5xx_error_rate_percent = 62%'],
                        contradictingEvidence: [],
                        missingEvidence: [],
                        relatedHistoricalIncidentIds: rcaInvocation === 1 ? [] : [incident1Id],
                        historicalRelevanceAssessment:
                          rcaInvocation === 1
                            ? 'No historical memories'
                            : 'Directly matches corrected historical incident INC-20261216-LOOP1',
                      },
                    ],
                    overallConfidence: {
                      score: rcaInvocation === 1 ? 0.55 : 0.88,
                      level: rcaInvocation === 1 ? 'MEDIUM' : 'HIGH',
                      rationale: 'Telemetry + memory assessment',
                      limitingFactors: [],
                    },
                    supportingEvidence: ['http_5xx_error_rate_percent = 62%'],
                    contradictingEvidence: [],
                    missingEvidence: [],
                    historicalMemoryReferences: [],
                    uncertaintyAndLimitations: [],
                    analysisSummary: title,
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
                      title: 'Restart payment-service pods',
                      actionType: 'MITIGATION',
                      stepDescription: 'Restart service pods.',
                      whyRecommended: 'Clears transient state.',
                      riskLevel: 'LOW',
                      risks: ['Brief restart'],
                      reversible: true,
                      rollbackPlan: 'Re-deploy previous image',
                      expectedOutcome: 'Service recovers',
                      verificationChecks: ['curl http://localhost:4103/health'],
                    },
                  ],
                  verificationSteps: ['Verify 5xx < 1%'],
                  safetyNotices: [],
                  uncertaintyAndLimitations: [],
                }),
              },
            },
          ],
        };
      },
    };

    const groqSvc = new GroqLlmService(groqAdapter);
    const orchestrator = new AgentOrchestrator({
      diagnostic: new DiagnosticAgent(prom, loki),
      memoryRetrieval: new MemoryRetrievalAgent(memorySvc),
      rca: new RootCauseAnalysisAgent(groqSvc),
      resolution: new ResolutionAgent(groqSvc),
      learning: new LearningService(memorySvc, invStore, historyWriter),
      investigationStore: invStore,
      incidentStore,
    });

    // 1. Run Investigation 1 (AI predicts wrong root cause "CPU throttling")
    const inv1 = await orchestrator.investigateIncident({
      incidentId: incident1Id,
      tenantId: 'acme',
    });
    expect(inv1.investigation.hypothesis).toContain('CPU throttling');

    // 2. Engineer REJECTS AI hypothesis, marks AI resolution ("Restart pods") UNSUCCESSFUL,
    //    and provides the actual root cause + additional observations
    const correctionStep1 = await orchestrator.submitFeedbackAndLearn(
      inv1.investigation.id,
      {
        verdict: FeedbackVerdict.INACCURATE,
        rootCauseDecision: RootCauseDecision.REJECTED,
        verifiedSuccess: false,
        verifiedRootCause:
          'PostgreSQL transaction handler leaked DB pool connections without finally release',
        attemptedResolution: 'Restarting payment-service pods did not stop pool exhaustion',
        resolutionNotes: 'Pod restart failed; pool saturated again within 30 seconds',
        additionalObservations: ['Observed unclosed pg client in /payments/charge catch path'],
        submittedBy: 'alice@acme.io',
      },
    );

    // Original AI hypothesis is preserved untouched; incident is NOT prematurely marked RESOLVED
    expect(correctionStep1.investigation.hypothesis).toContain('CPU throttling');
    expect(correctionStep1.feedback.proposedRootCause).toContain('CPU throttling');
    expect(correctionStep1.feedback.correctedAt).toBeTruthy();
    expect(correctionStep1.investigation.status).toBe(
      InvestigationStatus.AWAITING_ENGINEER_FEEDBACK,
    );
    expect(incidentsMap.get(incident1Id)?.status).not.toBe(IncidentStatus.RESOLVED);
    expect(
      historyLog.some((e) => e.eventType === IncidentHistoryEventType.ROOT_CAUSE_CORRECTED),
    ).toBe(true);

    // 3. Engineer then confirms the ACTUAL successful fix -> retained as VERIFIED_SUCCESS, incident RESOLVED
    const verifiedFix = await orchestrator.submitFeedbackAndLearn(
      inv1.investigation.id,
      {
        verdict: FeedbackVerdict.PARTIALLY_ACCURATE,
        rootCauseDecision: RootCauseDecision.CORRECTED,
        verifiedSuccess: true,
        verifiedRootCause:
          'PostgreSQL transaction handler leaked DB pool connections without finally release',
        resolutionNotes: 'Wrapped DB client acquisition in try/finally client.release()',
        additionalObservations: ['Confirmed 0 leaked connections after 15-minute load soak'],
        submittedBy: 'alice@acme.io',
      },
    );

    expect(verifiedFix.investigation.status).toBe(InvestigationStatus.COMPLETED);
    expect(incidentsMap.get(incident1Id)?.status).toBe(IncidentStatus.RESOLVED);
    expect(hindsightSdk.records).toHaveLength(2);

    // 4. Future similar incident (#2) runs -> retrieves BOTH the unsuccessful attempt AND the corrected verified fix!
    const inv2 = await orchestrator.investigateIncident({
      incidentId: incident2Id,
      tenantId: 'acme',
    });

    const memResult2 = inv2.investigation.memoryRetrievalResult!;
    expect(memResult2.verifiedResolutions).toHaveLength(1);
    expect(memResult2.unsuccessfulAttempts).toHaveLength(1);
    expect(memResult2.verifiedResolutions[0]?.confirmedRootCause).toContain(
      'leaked DB pool connections',
    );
    expect(memResult2.unsuccessfulAttempts[0]?.historicalResolution).toContain(
      'Restarting payment-service pods did not stop pool exhaustion',
    );
    expect(inv2.investigation.hypothesis).toContain('leaked DB pool connections');
  });
});
