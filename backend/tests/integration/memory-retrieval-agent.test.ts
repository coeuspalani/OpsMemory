import { beforeEach, describe, expect, it } from 'vitest';
import {
  DiagnosticResult,
  IncidentSeverity,
  MemoryCategory,
  MemoryVerificationResult,
} from '@opsmemory/shared';
import { MemoryRetrievalAgent } from '../../src/agents/memory-retrieval.agent';
import { resetEnvConfigCache } from '../../src/config/env';
import {
  HindsightBankConfig,
  HindsightIntegrationClient,
  HindsightRecallFact,
  HindsightRecallOptions,
  HindsightReflectOptions,
  HindsightRetainOptions,
  HindsightSdkAdapter,
} from '../../src/integrations/hindsight/hindsight.client';
import { MemoryService } from '../../src/services/memory/memory.service';

class BehavioralHindsightSdk implements HindsightSdkAdapter {
  private readonly records: Array<HindsightRecallFact & { bankId: string }> = [];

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
        const matches = tokens.filter((t) => lower.includes(t)).length;
        return {
          ...r,
          scores: { reranker: tokens.length > 0 ? Math.round((matches / tokens.length) * 100) / 100 : 0 },
        };
      });

    return { results };
  }

  async reflect(
    bankId: string,
    query: string,
    options?: HindsightReflectOptions,
  ): Promise<{ text: string; based_on?: { memories?: HindsightRecallFact[] } }> {
    const recalled = await this.recall(bankId, query, {
      tags: options?.tags,
      tagsMatch: options?.tagsMatch,
    });
    return {
      text: `Synthesized ${recalled.results.length} past incident(s) for query.`,
      based_on: { memories: recalled.results },
    };
  }
}

describe('MemoryRetrievalAgent End-to-End Integration', () => {
  beforeEach(() => {
    process.env.DATABASE_URL = 'postgresql://opsmemory:pass@localhost:5432/opsmemory';
    process.env.HINDSIGHT_API_URL = 'http://localhost:8888';
    process.env.HINDSIGHT_RECALL_MIN_SCORE = '0.15';
    resetEnvConfigCache();
  });

  it('retrieves, categorizes, and contrasts historical memories against live diagnostics', async () => {
    const sdk = new BehavioralHindsightSdk();
    const memoryService = new MemoryService(new HindsightIntegrationClient(sdk));
    const agent = new MemoryRetrievalAgent(memoryService);

    // Seed verified success, verified unsuccessful attempt, and unconfirmed hypothesis
    await memoryService.retainVerifiedOutcome({
      tenantId: 'acme',
      incidentId: 'inc-hist-1',
      affectedService: 'order-service',
      incidentCategory: MemoryCategory.DATABASE,
      observedSymptoms: ['Database connection pool exhausted', 'HTTP 503 on POST /orders'],
      diagnosticEvidence: ['db_connection_utilization_percent=100%'],
      suspectedRootCause: 'Pool leak',
      confirmedRootCause: 'Connection pool exhaustion caused by unindexed query',
      troubleshootingSteps: ['Inspected Prometheus DB pool gauge'],
      resolution: 'Added missing index on orders table',
      verifiedSuccess: true,
      verifiedBy: 'alice@acme.io',
      timestamp: '2026-12-10T01:00:00.000Z',
    });

    await memoryService.retainVerifiedOutcome({
      tenantId: 'acme',
      incidentId: 'inc-hist-2',
      affectedService: 'order-service',
      incidentCategory: MemoryCategory.DATABASE,
      observedSymptoms: ['Database connection pool exhausted', 'HTTP 503'],
      diagnosticEvidence: ['db_connection_utilization_percent=100%'],
      suspectedRootCause: 'Application bug from recent deploy',
      confirmedRootCause: 'Connection pool exhaustion caused by unindexed query',
      troubleshootingSteps: ['Rolled back order-service deployment'],
      resolution: 'Rollback of v2.1.0 (did not resolve pool saturation)',
      verifiedSuccess: false,
      verifiedBy: 'bob@acme.io',
      timestamp: '2026-12-12T01:00:00.000Z',
    });

    await memoryService.retainExperience({
      tenantId: 'acme',
      incidentId: 'inc-hist-3',
      affectedService: 'order-service',
      incidentCategory: MemoryCategory.DATABASE,
      observedSymptoms: ['Database connection pool exhausted'],
      diagnosticEvidence: ['Slow SQL queries observed'],
      suspectedRootCause: 'Possible lock contention on payment ledger',
      confirmedRootCause: null,
      troubleshootingSteps: ['Checked active DB locks'],
      resolution: null,
      verificationResult: MemoryVerificationResult.UNVERIFIED_HYPOTHESIS,
      timestamp: '2026-12-14T01:00:00.000Z',
    });

    const diagnosticResult: DiagnosticResult = {
      incidentId: 'inc-live-99',
      investigationId: 'inv-live-99',
      affectedService: 'order-service',
      timeWindow: {
        start: '2026-12-16T02:50:00.000Z',
        end: '2026-12-16T03:00:00.000Z',
        baselineStart: '2026-12-16T02:24:00.000Z',
        baselineEnd: '2026-12-16T02:49:00.000Z',
        stepSeconds: 15,
      },
      metricsRetrieved: [
        {
          metricName: 'db_connection_utilization_percent',
          query: '100 * max(db_connection_utilization_ratio{service="order-service"})',
          unit: '%',
          currentValue: 100,
          currentAverage: 98,
          baselineAverage: 25,
          deltaPercent: 292,
          sampleCount: 4,
          latestTimestamp: '2026-12-16T02:59:00.000Z',
          status: 'ok',
        },
      ],
      relevantLogEntries: [
        {
          timestamp: '2026-12-16T02:58:00.000Z',
          level: 'error',
          service: 'order-service',
          message: 'Database connection pool exhausted: all 12 connections in use',
          raw: '{}',
        },
      ],
      recurringErrorPatterns: [
        {
          pattern: 'Database connection pool exhausted: all <N> connections in use',
          count: 4,
          sampleMessage: 'Database connection pool exhausted: all 12 connections in use',
          firstSeen: '2026-12-16T02:55:00.000Z',
          lastSeen: '2026-12-16T02:58:00.000Z',
        },
      ],
      observedAnomalies: [
        {
          code: 'DB_CONNECTION_EXHAUSTION',
          severity: 'critical',
          metricOrSource: 'db_connection_utilization_percent',
          observedValue: '100%',
          baselineOrThreshold: 'baseline avg 25%',
          description: 'DB connection pool saturated',
          detectedAt: '2026-12-16T02:59:00.000Z',
        },
      ],
      evidenceTimestamps: ['2026-12-16T02:59:00.000Z'],
      missingInformation: [],
      diagnosticSummary: 'DB connection pool saturated at 100% on order-service.',
      generatedAt: '2026-12-16T03:00:00.000Z',
    };

    const result = await agent.retrieveRelevantMemories({
      tenantId: 'acme',
      investigationId: 'inv-live-99',
      incident: {
        id: 'inc-live-99',
        incidentCode: 'INC-20261216-999999',
        title: 'DatabaseConnectionExhaustion on order-service',
        description: 'Pool utilization reached 100%',
        alertName: 'DatabaseConnectionExhaustion',
        severity: IncidentSeverity.SEV1,
        serviceName: 'order-service',
        environment: 'simulation',
      },
      diagnosticResult,
      userQuestion: 'Have we seen order-service pool exhaustion before?',
    });

    expect(result.degraded).toBe(false);
    expect(result.hasRelevantMemories).toBe(true);
    expect(result.verifiedResolutions).toHaveLength(1);
    expect(result.unsuccessfulAttempts).toHaveLength(1);
    expect(result.unconfirmedHypotheses).toHaveLength(1);
    expect(result.historicalIncidentIds).toEqual(
      expect.arrayContaining(['inc-hist-1', 'inc-hist-2', 'inc-hist-3']),
    );
    expect(result.confirmedRootCauses).toContain(
      'Connection pool exhaustion caused by unindexed query',
    );
    expect(result.historicalResolutions).toEqual(['Added missing index on orders table']);
    expect(
      result.recurringOperationalPatterns.some((p) => p.source === 'memory_cluster'),
    ).toBe(true);
  });
});
