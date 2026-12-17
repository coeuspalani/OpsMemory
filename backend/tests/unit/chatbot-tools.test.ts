import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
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
import { LokiClient } from '../../src/integrations/monitoring/loki.client';
import { PrometheusClient } from '../../src/integrations/monitoring/prometheus.client';
import {
  ChatbotToolExecutor,
  ToolExecutionContext,
} from '../../src/services/chat/chatbot-tools';
import { InfrastructureProbeService } from '../../src/services/chat/infrastructure-probe.service';
import { OpsMemoryEngine } from '../../src/services/memory/memory.service';

const SAMPLE_INCIDENT_ID = '11111111-1111-4111-8111-111111111111';
const SAMPLE_INVESTIGATION_ID = '22222222-2222-4222-8222-222222222222';

function buildIncident(): Incident {
  return {
    id: SAMPLE_INCIDENT_ID,
    incidentCode: 'INC-20261216-T1',
    externalId: 'grafana:fp-1',
    fingerprint: 'fp-1',
    alertName: 'DatabaseConnectionExhaustion',
    title: 'Payment Service DB Pool Saturated',
    description: 'Pool reached 100%',
    severity: IncidentSeverity.SEV1,
    status: IncidentStatus.AWAITING_ENGINEER_FEEDBACK,
    source: IncidentSource.GRAFANA,
    serviceName: 'payment-service',
    environment: 'simulation',
    labels: { service: 'payment-service' },
    annotations: {},
    occurrenceCount: 2,
    startedAt: '2026-12-16T03:00:00.000Z',
    lastSeenAt: '2026-12-16T03:01:00.000Z',
    resolvedAt: null,
    createdAt: '2026-12-16T03:00:01.000Z',
    updatedAt: '2026-12-16T03:01:00.000Z',
  };
}

function buildInvestigation(tenantId = 'acme'): Investigation {
  return {
    id: SAMPLE_INVESTIGATION_ID,
    incidentId: SAMPLE_INCIDENT_ID,
    tenantId,
    status: InvestigationStatus.AWAITING_ENGINEER_FEEDBACK,
    triggerSource: 'AUTO',
    hypothesis: 'Pool exhausted',
    rootCauseSummary: 'Pool saturated at 10/10 connections',
    confidenceScore: 0.8,
    recommendedActions: ['Inspect pool size'],
    memoryReferences: [],
    diagnosticResult: null,
    memoryRetrievalResult: null,
    rcaResult: null,
    resolutionPlan: null,
    degradedStages: [],
    failureMessages: [],
    durationMs: 120,
    startedAt: '2026-12-16T03:00:02.000Z',
    completedAt: null,
    createdAt: '2026-12-16T03:00:02.000Z',
    updatedAt: '2026-12-16T03:00:05.000Z',
  };
}

describe('ChatbotToolExecutor Unit Tests (All 8 Tools + Security)', () => {
  const validCtx: ToolExecutionContext = {
    tenantId: 'acme',
    userId: 'alice@acme.io',
    authorized: true,
    activeIncidentId: SAMPLE_INCIDENT_ID,
    activeInvestigationId: SAMPLE_INVESTIGATION_ID,
    activeService: 'payment-service',
  };

  beforeEach(() => {
    process.env.DATABASE_URL = 'postgresql://opsmemory:pass@localhost:5432/opsmemory';
    process.env.PROMETHEUS_URL = 'http://prometheus:9090';
    process.env.LOKI_URL = 'http://loki:3100';
    resetEnvConfigCache();
  });

  function createExecutor(overrides: { promFail?: boolean; lokiFail?: boolean } = {}) {
    const incident = buildIncident();
    const investigation = buildInvestigation('acme');

    const prom = new PrometheusClient({
      fetchImpl: async () => {
        if (overrides.promFail) {
          return new Response('Prometheus down', { status: 503 });
        }
        return new Response(
          JSON.stringify({
            status: 'success',
            data: {
              resultType: 'matrix',
              result: [{ metric: { service: 'payment-service' }, values: [[1765854000, '95']] }],
            },
          }),
          { status: 200 },
        );
      },
    });

    const loki = new LokiClient({
      fetchImpl: async () => {
        if (overrides.lokiFail) {
          throw new Error('Loki unreachable');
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
                        message:
                          'DB error on postgresql://opsmemory:secret123@postgres:5432/db: DbPoolExhaustedError',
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
            id: 'mem-1',
            text: 'Historical pool exhaustion fixed by closing transactions',
            score: 0.9,
            factType: 'experience',
            incidentId: 'inc-hist-1',
            affectedService: 'payment-service',
            verificationResult: MemoryVerificationResult.VERIFIED_SUCCESS,
            confirmedRootCause: 'Unclosed transactions',
            resolution: 'Closed DB connections in finally block',
            occurredAt: '2026-12-01T00:00:00.000Z',
            tags: [],
            metadata: {},
          },
        ],
        verifiedSuccesses: [
          {
            id: 'mem-1',
            text: 'Historical pool exhaustion fixed by closing transactions',
            score: 0.9,
            factType: 'experience',
            incidentId: 'inc-hist-1',
            affectedService: 'payment-service',
            verificationResult: MemoryVerificationResult.VERIFIED_SUCCESS,
            confirmedRootCause: 'Unclosed transactions',
            resolution: 'Closed DB connections in finally block',
            occurredAt: '2026-12-01T00:00:00.000Z',
            tags: [],
            metadata: {},
          },
        ],
        unsuccessfulAttempts: [],
        unverifiedHypotheses: [],
      }),
    };

    const incidentsPort = {
      findById: async (id: string) => (id === SAMPLE_INCIDENT_ID ? incident : null),
      list: async () => ({ incidents: [incident], total: 1 }),
    };

    const investigationsPort = {
      findById: async (id: string) =>
        id === SAMPLE_INVESTIGATION_ID ? investigation : null,
      listByIncidentId: async (id: string) =>
        id === SAMPLE_INCIDENT_ID ? [investigation] : [],
      getTimeline: async () => [],
      listVerifiedFeedback: async () => [
        {
          id: 'fb-1',
          tenantId: 'acme',
          incidentId: SAMPLE_INCIDENT_ID,
          investigationId: SAMPLE_INVESTIGATION_ID,
          verdict: FeedbackVerdict.VERIFIED_ACCURATE,
          rootCauseDecision: RootCauseDecision.CONFIRMED,
          proposedRootCause: 'Missing index on payments',
          verifiedSuccess: true,
          verifiedRootCause: 'Missing index on payments',
          attemptedResolution: null,
          resolutionNotes: 'Added index and closed connections',
          additionalObservations: [],
          submittedBy: 'alice@acme.io',
          syncedToMemory: true,
          memoryDegraded: false,
          memoryStatus: 'RETAINED',
          memoryIdempotencyKey: 'key-1',
          correctedAt: null,
          createdAt: '2026-12-16T03:05:00.000Z',
          updatedAt: '2026-12-16T03:05:00.000Z',
        },
      ],
    };

    const probe = new InfrastructureProbeService(prom, incidentsPort);

    return new ChatbotToolExecutor({
      incidents: incidentsPort,
      investigations: investigationsPort,
      prometheus: prom,
      loki,
      memory,
      probe,
    });
  }

  it('executes all 8 approved tools independently and redacts credentials from outputs', async () => {
    const executor = createExecutor();

    const r1 = await executor.executeTool('get_active_incidents', {}, validCtx);
    expect(r1.status).toBe('succeeded');
    expect(r1.evidenceCategory).toBe('LIVE_INFRASTRUCTURE');

    const r2 = await executor.executeTool(
      'get_incident_details',
      { incidentId: SAMPLE_INCIDENT_ID },
      validCtx,
    );
    expect(r2.status).toBe('succeeded');

    const r3 = await executor.executeTool(
      'query_prometheus_metrics',
      { service: 'payment-service', metric: 'db_pool', lookbackMinutes: 15 },
      validCtx,
    );
    expect(r3.status).toBe('succeeded');

    const r4 = await executor.executeTool(
      'query_loki_logs',
      { service: 'payment-service', level: 'error', limit: 10 },
      validCtx,
    );
    expect(r4.status).toBe('succeeded');
    // Ensure DB password in Loki log was redacted before reaching LLM/user
    expect(JSON.stringify(r4.data)).not.toContain('secret123');

    const r5 = await executor.executeTool(
      'recall_historical_incidents',
      { query: 'pool exhaustion', affectedService: 'payment-service' },
      validCtx,
    );
    expect(r5.status).toBe('succeeded');
    expect(r5.evidenceCategory).toBe('HISTORICAL_MEMORY');

    const r6 = await executor.executeTool(
      'get_investigation_status',
      { investigationId: SAMPLE_INVESTIGATION_ID },
      validCtx,
    );
    expect(r6.status).toBe('succeeded');

    const r7 = await executor.executeTool(
      'get_service_health',
      { service: 'payment-service' },
      validCtx,
    );
    expect(r7.status).toBe('succeeded');

    const r8 = await executor.executeTool(
      'get_verified_resolution_history',
      { serviceName: 'payment-service' },
      validCtx,
    );
    expect(r8.status).toBe('succeeded');
    expect(r8.evidenceCategory).toBe('CONFIRMED_FEEDBACK');
  });

  it('blocks shell/SQL/LogQL injection attempts and invalid tool arguments via Zod', async () => {
    const executor = createExecutor();

    const badService = await executor.executeTool(
      'query_prometheus_metrics',
      { service: 'payment-service; rm -rf /', metric: 'all' },
      validCtx,
    );
    expect(badService.status).toBe('validation_error');

    const badLokiFilter = await executor.executeTool(
      'query_loki_logs',
      { service: 'payment-service', contains: 'error" | drop table incidents; --' },
      validCtx,
    );
    expect(badLokiFilter.status).toBe('validation_error');

    const badUuid = await executor.executeTool(
      'get_incident_details',
      { incidentId: 'SELECT * FROM incidents' },
      validCtx,
    );
    expect(badUuid.status).toBe('validation_error');
  });

  it('enforces authorization and tenant isolation before accessing incidents or memories', async () => {
    const executor = createExecutor();

    const unauth = await executor.executeTool(
      'get_active_incidents',
      {},
      { ...validCtx, authorized: false },
    );
    expect(unauth.status).toBe('unauthorized');

    const crossTenant = await executor.executeTool(
      'recall_historical_incidents',
      { query: 'db error', tenantId: 'other-tenant' },
      validCtx,
    );
    expect(crossTenant.status).toBe('unauthorized');

    // Investigation owned by 'acme', queried by 'beta-corp'
    const invLeak = await executor.executeTool(
      'get_investigation_status',
      { investigationId: SAMPLE_INVESTIGATION_ID },
      { ...validCtx, tenantId: 'beta-corp' },
    );
    expect(invLeak.status).toBe('unauthorized');
  });

  it('handles individual tool failures independently without throwing', async () => {
    const executor = createExecutor({ promFail: true });
    const promRes = await executor.executeTool(
      'query_prometheus_metrics',
      { service: 'payment-service', metric: 'db_pool' },
      validCtx,
    );
    expect(promRes.status).toBe('failed');
    expect(promRes.error).toContain('503');
  });
});
