import { describe, expect, it, vi } from 'vitest';
import {
  DiagnosticResult,
  IncidentSeverity,
  MemoryVerificationResult,
} from '@opsmemory/shared';
import { MemoryRetrievalAgent } from '../../src/agents/memory-retrieval.agent';
import { OpsMemoryEngine } from '../../src/services/memory/memory.service';

function createIncidentContext() {
  return {
    id: 'inc-current-1',
    incidentCode: 'INC-20261216-AA1122',
    title: 'Database connection failure on payment-service',
    description: 'Connection errors reported during checkout',
    alertName: 'DatabaseConnectionFailure',
    severity: IncidentSeverity.SEV1,
    serviceName: 'payment-service',
    environment: 'simulation',
  };
}

function createDiagnostic(
  overrides: Partial<DiagnosticResult> = {},
): DiagnosticResult {
  return {
    incidentId: 'inc-current-1',
    investigationId: 'inv-1',
    affectedService: 'payment-service',
    timeWindow: {
      start: '2026-12-16T02:40:00.000Z',
      end: '2026-12-16T02:55:00.000Z',
      baselineStart: '2026-12-16T02:14:00.000Z',
      baselineEnd: '2026-12-16T02:39:00.000Z',
      stepSeconds: 15,
    },
    metricsRetrieved: [
      {
        metricName: 'db_connection_utilization_percent',
        query: '100 * max(db_connection_utilization_ratio{service="payment-service"})',
        unit: '%',
        currentValue: 15,
        currentAverage: 15,
        baselineAverage: 14,
        deltaPercent: 7.14,
        sampleCount: 4,
        latestTimestamp: '2026-12-16T02:54:00.000Z',
        status: 'ok',
      },
    ],
    relevantLogEntries: [
      {
        timestamp: '2026-12-16T02:53:00.000Z',
        level: 'error',
        service: 'payment-service',
        message: 'connect ECONNREFUSED 10.0.4.12:5432 downstream network timeout',
        downstreamService: 'postgres-primary',
        raw: '{}',
      },
    ],
    recurringErrorPatterns: [
      {
        pattern: 'connect ECONNREFUSED <N>.<N>.<N>.<N>:<N> downstream network timeout',
        count: 5,
        sampleMessage: 'connect ECONNREFUSED 10.0.4.12:5432 downstream network timeout',
        firstSeen: '2026-12-16T02:51:00.000Z',
        lastSeen: '2026-12-16T02:53:00.000Z',
      },
    ],
    observedAnomalies: [
      {
        code: 'DOWNSTREAM_FAILURE_DETECTED',
        severity: 'critical',
        metricOrSource: 'loki',
        observedValue: '5 downstream error log(s)',
        baselineOrThreshold: '0 downstream failures',
        description: 'Network ECONNREFUSED errors to postgres-primary',
        detectedAt: '2026-12-16T02:53:00.000Z',
      },
    ],
    evidenceTimestamps: ['2026-12-16T02:53:00.000Z'],
    missingInformation: [],
    diagnosticSummary: 'Network ECONNREFUSED errors detected without DB pool saturation.',
    generatedAt: '2026-12-16T02:55:00.000Z',
    ...overrides,
  };
}

describe('MemoryRetrievalAgent Unit Tests', () => {
  it('distinguishes verified resolutions, unsuccessful attempts, unconfirmed hypotheses, and flags root-cause differences', async () => {
    const engine: OpsMemoryEngine = {
      retainExperience: vi.fn(),
      recallRelevantMemories: vi.fn().mockResolvedValue({
        bankId: 'opsmemory-tenant-acme',
        degraded: false,
        verifiedSuccesses: [],
        unsuccessfulAttempts: [],
        unverifiedHypotheses: [],
        memories: [
          {
            id: 'mem-1',
            text: 'Historical pool exhaustion fixed by increasing max_connections and adding index',
            score: 0.92,
            factType: 'experience',
            incidentId: 'inc-old-pool',
            affectedService: 'payment-service',
            incidentCategory: 'DATABASE',
            verificationResult: MemoryVerificationResult.VERIFIED_SUCCESS,
            suspectedRootCause: 'Connection pool leak',
            confirmedRootCause: 'Connection pool exhaustion from missing index',
            resolution: 'Added composite index and increased pool size',
            occurredAt: '2026-12-01T10:00:00.000Z',
            tags: [],
            metadata: {},
          },
          {
            id: 'mem-2',
            text: 'Restarted payment-service pods — did not fix DB connection issue',
            score: 0.85,
            factType: 'experience',
            incidentId: 'inc-old-fail',
            affectedService: 'payment-service',
            incidentCategory: 'DATABASE',
            verificationResult: MemoryVerificationResult.VERIFIED_UNSUCCESSFUL,
            suspectedRootCause: 'Stale socket cache',
            confirmedRootCause: 'DNS resolution failure after deploy v1.8',
            resolution: 'Restarted service pods (unsuccessful)',
            occurredAt: '2026-12-05T10:00:00.000Z',
            tags: [],
            metadata: {},
          },
          {
            id: 'mem-3',
            text: 'Unverified hypothesis about memory leak',
            score: 0.71,
            factType: 'experience',
            incidentId: 'inc-old-hyp',
            affectedService: 'payment-service',
            incidentCategory: 'DATABASE',
            verificationResult: MemoryVerificationResult.UNVERIFIED_HYPOTHESIS,
            suspectedRootCause: 'Possible GC pause',
            confirmedRootCause: 'Should be masked out',
            resolution: null,
            occurredAt: '2026-12-08T10:00:00.000Z',
            tags: [],
            metadata: {},
          },
        ],
      }),
      reflectOnPatterns: vi.fn().mockResolvedValue({
        bankId: 'opsmemory-tenant-acme',
        synthesis: 'Recurring connection issues across payment-service often stem from distinct network vs pool causes.',
        supportingMemories: [],
        degraded: false,
      }),
    };

    const agent = new MemoryRetrievalAgent(engine);
    const result = await agent.retrieveRelevantMemories({
      tenantId: 'acme',
      investigationId: 'inv-1',
      incident: createIncidentContext(),
      diagnosticResult: createDiagnostic(),
    });

    expect(result.hasRelevantMemories).toBe(true);
    expect(result.degraded).toBe(false);
    expect(result.verifiedResolutions).toHaveLength(1);
    expect(result.unsuccessfulAttempts).toHaveLength(1);
    expect(result.unconfirmedHypotheses).toHaveLength(1);

    // Ensure unconfirmed hypothesis never leaks a confirmedRootCause
    expect(result.unconfirmedHypotheses[0]?.confirmedRootCause).toBeNull();
    expect(result.unconfirmedHypotheses[0]?.cautionNotice).toContain('UNVERIFIED HYPOTHESIS');

    // Ensure unsuccessful attempt carries explicit warning
    expect(result.unsuccessfulAttempts[0]?.cautionNotice).toContain('DO NOT RECOMMEND AS A FIX');

    // Ensure mechanistic difference (historical pool exhaustion vs current network ECONNREFUSED) is surfaced
    const poolMemory = result.verifiedResolutions[0]!;
    expect(poolMemory.differencesFromCurrentIncident.join(' ')).toContain(
      'database connection pool saturation',
    );
    expect(poolMemory.cautionNotice).toContain('VERIFY BEFORE APPLYING');

    expect(result.historicalIncidentIds).toEqual(['inc-old-pool', 'inc-old-fail', 'inc-old-hyp']);
    expect(result.confirmedRootCauses).toEqual(['Connection pool exhaustion from missing index']);
    expect(result.historicalResolutions).toEqual(['Added composite index and increased pool size']);
    expect(result.recurringOperationalPatterns.some((p) => p.source === 'hindsight_reflect')).toBe(
      true,
    );
  });

  it('handles empty memory results cleanly', async () => {
    const engine: OpsMemoryEngine = {
      retainExperience: vi.fn(),
      recallRelevantMemories: vi.fn().mockResolvedValue({
        bankId: 'opsmemory-tenant-acme',
        memories: [],
        verifiedSuccesses: [],
        unsuccessfulAttempts: [],
        unverifiedHypotheses: [],
        degraded: false,
      }),
      reflectOnPatterns: vi.fn().mockResolvedValue({
        bankId: 'opsmemory-tenant-acme',
        synthesis: '',
        supportingMemories: [],
        degraded: false,
      }),
    };

    const agent = new MemoryRetrievalAgent(engine);
    const result = await agent.retrieveRelevantMemories({
      tenantId: 'acme',
      investigationId: 'inv-empty',
      incident: createIncidentContext(),
      diagnosticResult: createDiagnostic(),
    });

    expect(result.hasRelevantMemories).toBe(false);
    expect(result.degraded).toBe(false);
    expect(result.retrievedMemories).toEqual([]);
    expect(result.retrievalSummary).toContain('No relevant historical memories found');
  });

  it('handles Hindsight failures without crashing the investigation', async () => {
    const engine: OpsMemoryEngine = {
      retainExperience: vi.fn(),
      recallRelevantMemories: vi.fn().mockRejectedValue(new Error('Hindsight connection timed out')),
      reflectOnPatterns: vi.fn(),
    };

    const agent = new MemoryRetrievalAgent(engine);
    const result = await agent.retrieveRelevantMemories({
      tenantId: 'acme',
      investigationId: 'inv-err',
      incident: createIncidentContext(),
      diagnosticResult: createDiagnostic(),
    });

    expect(result.degraded).toBe(true);
    expect(result.degradedReason).toContain('Hindsight connection timed out');
    expect(result.hasRelevantMemories).toBe(false);
    expect(result.retrievedMemories).toEqual([]);
  });
});
