import { randomUUID } from 'crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  DiagnosticResult,
  Incident,
  IncidentSeverity,
  IncidentSource,
  IncidentStatus,
  MemoryRetrievalResult,
} from '@opsmemory/shared';
import { DiagnosticAgent } from '../../src/agents/diagnostic.agent';
import { MemoryRetrievalAgent } from '../../src/agents/memory-retrieval.agent';
import { RootCauseAnalysisAgent } from '../../src/agents/root-cause-analysis.agent';
import { resetEnvConfigCache } from '../../src/config/env';
import { GroqLlmService, GroqSdkAdapter } from '../../src/integrations/groq/groq.client';
import {
  HindsightIntegrationClient,
  HindsightSdkAdapter,
} from '../../src/integrations/hindsight/hindsight.client';
import { LokiClient } from '../../src/integrations/monitoring/loki.client';
import { PrometheusClient } from '../../src/integrations/monitoring/prometheus.client';
import { MemoryService } from '../../src/services/memory/memory.service';
import { diagnosticsTracker } from '../../src/telemetry/diagnostics-tracker';
import { clearTraceSpansBuffer } from '../../src/telemetry/tracing';
import { logger } from '../../src/utils/logger';
import {
  runWithRequestContext,
  setConversationContext,
  setIncidentContext,
  setInvestigationContext,
} from '../../src/utils/request-context';

function makeIncident(overrides: Partial<Incident> = {}): Incident {
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    incidentCode: 'INC-2026-9001',
    title: 'Payment Service PostgreSQL connection pool exhausted',
    description: 'Active connections hit 100% and HTTP 5xx exceeded 25%',
    severity: IncidentSeverity.CRITICAL,
    status: IncidentStatus.OPEN,
    source: IncidentSource.GRAFANA_WEBHOOK,
    serviceName: 'payment-service',
    environment: 'production',
    alertName: 'PaymentDbPoolExhausted',
    fingerprint: 'fp-diag-test-01',
    labels: { service: 'payment-service', severity: 'critical' },
    annotations: { summary: 'Connection timeout acquiring DB connection' },
    startedAt: now,
    acknowledgedAt: null,
    resolvedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('Developer Diagnostics Telemetry & Sanitization', () => {
  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = 'postgresql://opsmemory:secretpass@localhost:5432/opsmemory';
    process.env.PROMETHEUS_URL = 'http://prometheus:9090';
    process.env.LOKI_URL = 'http://loki:3100';
    process.env.HINDSIGHT_API_URL = 'http://hindsight:8888';
    process.env.HINDSIGHT_API_KEY = 'hs_test_secret_token_98765';
    process.env.GROQ_API_KEY = 'gsk_test_secret_key_1234567890';
    process.env.MONITORING_TIMEOUT_MS = '1000';
    process.env.HINDSIGHT_TIMEOUT_MS = '1000';
    process.env.GROQ_TIMEOUT_MS = '1000';
    resetEnvConfigCache();
    diagnosticsTracker.clearInMemoryBuffers();
    clearTraceSpansBuffer();
  });

  it('redacts secrets, API keys, and sensitive raw prompts from structured logs and application errors', async () => {
    const reqId = `req-${randomUUID()}`;
    const incId = randomUUID();

    await runWithRequestContext(reqId, async () => {
      setIncidentContext(incId);
      logger.error('Upstream Groq call failed for bearer Bearer gsk_super_secret_999999', {
        component: 'groq.client',
        apiKey: 'gsk_raw_api_key_abc123',
        rawPrompt: 'SECRET SYSTEM PROMPT SHOULD NOT LEAK',
        nested: {
          authorization: 'Bearer hs_secret_token_xyz',
          prompt: 'raw user prompt body',
        },
        databaseUrl: 'postgresql://admin:ultraSecretPass@db.internal:5432/prod',
      });
    });

    const snapshot = await diagnosticsTracker.getDeveloperSnapshot({ requestId: reqId });
    expect(snapshot.applicationErrors).toHaveLength(1);
    const err = snapshot.applicationErrors[0]!;
    expect(err.requestId).toBe(reqId);
    expect(err.incidentId).toBe(incId);
    expect(err.message).not.toContain('gsk_super_secret_999999');
    expect(err.message).not.toContain('gsk_raw_api_key_abc123');
    expect(err.message).not.toContain('SECRET SYSTEM PROMPT SHOULD NOT LEAK');
    expect(err.message).not.toContain('hs_secret_token_xyz');
    expect(err.message).not.toContain('ultraSecretPass');
  });

  it('pinpoints Prometheus and Loki failures to diagnostic_agent and records retry attempts', async () => {
    const incident = makeIncident();
    const investigationId = randomUUID();
    const requestId = `req-${randomUUID()}`;

    const failingProm = new PrometheusClient({
      baseUrl: 'http://prometheus:9090',
      fetchImpl: async () => new Response('upstream unavailable', { status: 503 }),
    });
    const failingLoki = new LokiClient({
      baseUrl: 'http://loki:3100',
      fetchImpl: async () => new Response('loki gateway error', { status: 502 }),
    });
    const agent = new DiagnosticAgent(failingProm, failingLoki);

    const result = await runWithRequestContext(requestId, () =>
      agent.diagnoseFromIncidentRecord(incident, investigationId),
    );

    expect(result.missingInformation.length).toBeGreaterThan(0);

    const snapshot = await diagnosticsTracker.getDeveloperSnapshot({ investigationId });
    expect(snapshot.agentExecutions).toHaveLength(1);
    expect(snapshot.agentExecutions[0]).toMatchObject({
      agentName: 'diagnostic_agent',
      operation: 'diagnose_incident',
      outputStatus: 'FAILED',
      errorCode: 'MONITORING_UNAVAILABLE',
      incidentId: incident.id,
      investigationId,
      requestId,
    });
    expect(snapshot.agentExecutions[0]!.traceId).not.toBe('none');
    expect(snapshot.providerFailures.prometheus.length).toBeGreaterThan(0);
    expect(snapshot.providerFailures.loki.length).toBeGreaterThan(0);
    expect(snapshot.providerFailures.prometheus[0]).toMatchObject({
      provider: 'prometheus',
      status: 'error',
      httpStatus: 503,
      attemptCount: 2,
    });
    expect(snapshot.providerFailures.loki[0]).toMatchObject({
      provider: 'loki',
      status: 'error',
      httpStatus: 503,
      attemptCount: 2,
    });
    expect(snapshot.providerFailures.loki[0]!.errorMessage).toContain('502');
    expect(snapshot.failedInvestigations[0]).toMatchObject({
      id: investigationId,
      failingStage: 'diagnostic_agent.diagnose_incident',
      failingErrorCode: 'MONITORING_UNAVAILABLE',
    });
    expect(snapshot.traceSpans.length).toBeGreaterThan(0);
  });

  it('pinpoints Hindsight failures to memory_retrieval_agent without crashing investigation', async () => {
    const incident = makeIncident();
    const investigationId = randomUUID();
    const requestId = `req-${randomUUID()}`;

    const failingSdk: HindsightSdkAdapter = {
      createBank: async () => ({ bankId: 'ops_default-tenant' }),
      retain: async () => ({ itemsCount: 1 }),
      recall: async () => {
        throw Object.assign(new Error('Hindsight vector store timeout'), { status: 504 });
      },
      reflect: async () => ({ text: '' }),
    };

    const hindsightClient = new HindsightIntegrationClient(failingSdk);
    const memoryService = new MemoryService(hindsightClient);
    const memoryAgent = new MemoryRetrievalAgent(memoryService);

    const now = new Date().toISOString();
    const tenMinAgo = new Date(Date.now() - 10 * 60_000).toISOString();
    const twentyMinAgo = new Date(Date.now() - 20 * 60_000).toISOString();
    const diagnosticStub: DiagnosticResult = {
      incidentId: incident.id,
      investigationId,
      affectedService: 'payment-service',
      timeWindow: {
        start: tenMinAgo,
        end: now,
        baselineStart: twentyMinAgo,
        baselineEnd: tenMinAgo,
        stepSeconds: 30,
      },
      metricsRetrieved: [],
      relevantLogEntries: [],
      recurringErrorPatterns: [],
      observedAnomalies: [],
      evidenceTimestamps: [],
      missingInformation: [],
      diagnosticSummary: 'DB pool saturated',
      generatedAt: new Date().toISOString(),
    };

    const res = await runWithRequestContext(requestId, () =>
      memoryAgent.retrieveRelevantMemories({
        tenantId: 'default-tenant',
        investigationId,
        incident,
        diagnosticResult: diagnosticStub,
      }),
    );

    expect(res.degraded).toBe(true);

    const snapshot = await diagnosticsTracker.getDeveloperSnapshot({ investigationId });
    expect(snapshot.agentExecutions[0]).toMatchObject({
      agentName: 'memory_retrieval_agent',
      operation: 'retrieve_relevant_memories',
      outputStatus: 'DEGRADED',
      errorCode: 'HINDSIGHT_UNAVAILABLE',
      investigationId,
      requestId,
    });
    expect(snapshot.providerFailures.hindsight.length).toBeGreaterThan(0);
    expect(snapshot.providerFailures.hindsight[0]).toMatchObject({
      provider: 'hindsight',
      status: 'error',
      attemptCount: 2,
    });
  });

  it('pinpoints Groq LLM failures to root_cause_analysis_agent and supports correlation filtering', async () => {
    const incidentA = makeIncident();
    const investigationA = randomUUID();
    const conversationB = randomUUID();
    const requestA = `req-${randomUUID()}`;
    const requestB = `req-${randomUUID()}`;

    const failingGroqAdapter: GroqSdkAdapter = {
      createChatCompletion: async () => {
        throw Object.assign(new Error('Groq rate limit exceeded with gsk_leaked_token_555'), {
          status: 429,
        });
      },
    };
    const rcaAgent = new RootCauseAnalysisAgent(new GroqLlmService(failingGroqAdapter));

    const emptyMemory: MemoryRetrievalResult = {
      incidentId: incidentA.id,
      investigationId: investigationA,
      affectedService: 'payment-service',
      queryConstructed: {
        affectedService: 'payment-service',
        symptoms: ['PaymentDbPoolExhausted'],
        errorDescriptions: [],
        diagnosticEvidence: [],
        queryText: 'payment-service pool exhausted',
      },
      retrievedMemories: [],
      verifiedResolutions: [],
      unsuccessfulAttempts: [],
      unconfirmedHypotheses: [],
      recurringOperationalPatterns: [],
      historicalIncidentIds: [],
      confirmedRootCauses: [],
      historicalResolutions: [],
      importantDifferences: [],
      reflectionSummary: null,
      hasRelevantMemories: false,
      degraded: false,
      retrievalSummary: 'No prior memories found',
      generatedAt: new Date().toISOString(),
    };

    const now = new Date().toISOString();
    const tenMinAgo = new Date(Date.now() - 10 * 60_000).toISOString();
    const twentyMinAgo = new Date(Date.now() - 20 * 60_000).toISOString();
    const diagStub: DiagnosticResult = {
      incidentId: incidentA.id,
      investigationId: investigationA,
      affectedService: 'payment-service',
      timeWindow: {
        start: tenMinAgo,
        end: now,
        baselineStart: twentyMinAgo,
        baselineEnd: tenMinAgo,
        stepSeconds: 30,
      },
      metricsRetrieved: [],
      relevantLogEntries: [],
      recurringErrorPatterns: [],
      observedAnomalies: [],
      evidenceTimestamps: [],
      missingInformation: [],
      diagnosticSummary: 'DB pool saturated',
      generatedAt: new Date().toISOString(),
    };

    await runWithRequestContext(requestA, async () => {
      await rcaAgent.analyze({
        investigationId: investigationA,
        incident: incidentA,
        diagnosticResult: diagStub,
        memoryRetrievalResult: emptyMemory,
      });
    });

    // Unrelated conversation telemetry on requestB must not leak into investigationA filter
    await runWithRequestContext(requestB, async () => {
      setConversationContext(conversationB);
      setInvestigationContext(randomUUID());
      await diagnosticsTracker.trackAgentExecution(
        {
          agentName: 'conversational_intelligence',
          operation: 'send_message',
          inputReference: `conversation:${conversationB}`,
          conversationId: conversationB,
        },
        async () => 'ok',
      );
    });

    const filteredInv = await diagnosticsTracker.getDeveloperSnapshot({
      investigationId: investigationA,
    });
    expect(filteredInv.agentExecutions).toHaveLength(1);
    expect(filteredInv.agentExecutions[0]).toMatchObject({
      agentName: 'root_cause_analysis_agent',
      outputStatus: 'FAILED',
      errorCode: 'GROQ_ANALYSIS_FAILED',
      requestId: requestA,
    });
    expect(filteredInv.providerFailures.groq).toHaveLength(1);
    expect(filteredInv.providerFailures.groq[0]!.errorMessage).not.toContain('gsk_leaked_token_555');

    const filteredConv = await diagnosticsTracker.getDeveloperSnapshot({
      conversationId: conversationB,
    });
    expect(filteredConv.agentExecutions).toHaveLength(1);
    expect(filteredConv.agentExecutions[0]!.conversationId).toBe(conversationB);
  });
});
