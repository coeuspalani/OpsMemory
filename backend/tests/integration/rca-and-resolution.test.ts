import { beforeEach, describe, expect, it } from 'vitest';
import {
  DiagnosticResult,
  IncidentSeverity,
  MemoryRetrievalResult,
  MemoryVerificationResult,
} from '@opsmemory/shared';
import { ResolutionAgent } from '../../src/agents/resolution.agent';
import { RootCauseAnalysisAgent } from '../../src/agents/root-cause-analysis.agent';
import { resetEnvConfigCache } from '../../src/config/env';
import { GroqLlmService, GroqSdkAdapter } from '../../src/integrations/groq/groq.client';

function buildIncident() {
  return {
    id: 'inc-rca-1',
    incidentCode: 'INC-20261216-RCA001',
    title: 'Database connection failures on payment-service',
    description: 'Checkout failing with database connection errors',
    alertName: 'DatabaseConnectionFailure',
    severity: IncidentSeverity.SEV1,
    serviceName: 'payment-service',
    environment: 'simulation',
    startedAt: '2026-12-16T03:00:00.000Z',
    labels: { service: 'payment-service', severity: 'SEV1' },
    annotations: { summary: 'Database connection failures on payment-service' },
  };
}

function buildDiagnostic(overrides: Partial<DiagnosticResult> = {}): DiagnosticResult {
  return {
    incidentId: 'inc-rca-1',
    investigationId: 'inv-rca-1',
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
        currentValue: 18,
        currentAverage: 16,
        baselineAverage: 15,
        deltaPercent: 6.6,
        sampleCount: 5,
        latestTimestamp: '2026-12-16T03:04:00.000Z',
        status: 'ok',
      },
    ],
    relevantLogEntries: [
      {
        timestamp: '2026-12-16T03:03:00.000Z',
        level: 'error',
        service: 'payment-service',
        message: 'connect ECONNREFUSED 10.0.4.12:5432',
        downstreamService: 'postgres-primary',
        raw: '{}',
      },
    ],
    recurringErrorPatterns: [
      {
        pattern: 'connect ECONNREFUSED <N>.<N>.<N>.<N>:<N>',
        count: 6,
        sampleMessage: 'connect ECONNREFUSED 10.0.4.12:5432',
        firstSeen: '2026-12-16T03:01:00.000Z',
        lastSeen: '2026-12-16T03:03:00.000Z',
      },
    ],
    observedAnomalies: [
      {
        code: 'DOWNSTREAM_FAILURE_DETECTED',
        severity: 'critical',
        metricOrSource: 'loki',
        observedValue: '6 downstream error log(s)',
        baselineOrThreshold: '0 downstream failures',
        description: 'Network ECONNREFUSED to postgres-primary',
        detectedAt: '2026-12-16T03:03:00.000Z',
      },
    ],
    evidenceTimestamps: ['2026-12-16T03:03:00.000Z'],
    missingInformation: [],
    diagnosticSummary: 'ECONNREFUSED errors in logs while DB pool utilization remains at 18%.',
    generatedAt: '2026-12-16T03:05:00.000Z',
    ...overrides,
  };
}

function buildMemoryResult(
  overrides: Partial<MemoryRetrievalResult> = {},
): MemoryRetrievalResult {
  return {
    incidentId: 'inc-rca-1',
    investigationId: 'inv-rca-1',
    affectedService: 'payment-service',
    queryConstructed: {
      affectedService: 'payment-service',
      symptoms: ['DatabaseConnectionFailure'],
      errorDescriptions: ['connect ECONNREFUSED 10.0.4.12:5432'],
      diagnosticEvidence: [],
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
    retrievalSummary: 'No relevant memories found.',
    generatedAt: '2026-12-16T03:05:00.000Z',
    ...overrides,
  };
}

describe('RootCauseAnalysisAgent & ResolutionAgent Scenarios', () => {
  beforeEach(() => {
    process.env.DATABASE_URL = 'postgresql://opsmemory:pass@localhost:5432/opsmemory';
    process.env.GROQ_API_KEY = 'gsk_test_dummy_key';
    resetEnvConfigCache();
  });

  it('Scenario 1: handles conflicting evidence and caps overconfident LLM scores', async () => {
    const adapter: GroqSdkAdapter = {
      createChatCompletion: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                rankedHypotheses: [
                  {
                    rank: 1,
                    title: 'Network reachability failure to PostgreSQL primary',
                    explanation:
                      'Logs show ECONNREFUSED while pool utilization stays at 18%, contradicting local pool exhaustion.',
                    confidence: {
                      score: 0.96, // Deliberately overconfident to test calibration cap
                      level: 'HIGH',
                      rationale: 'Strong log evidence of ECONNREFUSED',
                      limitingFactors: [],
                    },
                    supportingEvidence: ['Loki shows 6 ECONNREFUSED errors to 10.0.4.12:5432'],
                    contradictingEvidence: [
                      'Alert title mentions generic DB connection failure, yet db_connection_utilization_percent is only 18%',
                    ],
                    missingEvidence: ['Network packet/DNS probe from payment-service pod'],
                    relatedHistoricalIncidentIds: [],
                    historicalRelevanceAssessment: 'No historical network outage memories available.',
                  },
                ],
                overallConfidence: {
                  score: 0.96,
                  level: 'HIGH',
                  rationale: 'Primary hypothesis consistent with logs',
                  limitingFactors: [],
                },
                supportingEvidence: ['6 ECONNREFUSED log entries'],
                contradictingEvidence: ['DB connection pool utilization is 18% (below saturation)'],
                missingEvidence: [],
                historicalMemoryReferences: [],
                uncertaintyAndLimitations: ['Missing network-level telemetry'],
                analysisSummary: 'Evidence conflicts with pool exhaustion and points toward network reachability.',
              }),
            },
          },
        ],
      }),
    };

    const rcaAgent = new RootCauseAnalysisAgent(new GroqLlmService(adapter));
    const result = await rcaAgent.analyze({
      investigationId: 'inv-conflict',
      incident: buildIncident(),
      diagnosticResult: buildDiagnostic(),
      memoryRetrievalResult: buildMemoryResult(),
    });

    expect(result.degraded).toBe(false);
    expect(result.contradictingEvidence.length).toBeGreaterThan(0);
    // Calibrated cap due to contradicting evidence + no historical memories
    expect(result.overallConfidence.score).toBeLessThanOrEqual(0.74);
    expect(result.overallConfidence.level).toBe('MEDIUM');
  });

  it('Scenario 2: handles no-memory case and prioritizes safe reversible actions requiring engineer approval', async () => {
    let callIdx = 0;
    const adapter: GroqSdkAdapter = {
      createChatCompletion: async () => {
        callIdx += 1;
        if (callIdx === 1) {
          return {
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    rankedHypotheses: [
                      {
                        rank: 1,
                        title: 'Unprecedented downstream DB connectivity drop',
                        explanation: 'No historical precedent exists in Hindsight.',
                        confidence: {
                          score: 0.62,
                          level: 'MEDIUM',
                          rationale: 'Supported by Loki logs only',
                          limitingFactors: ['No historical memory corroboration'],
                        },
                        supportingEvidence: ['ECONNREFUSED in Loki logs'],
                        contradictingEvidence: [],
                        missingEvidence: [],
                        relatedHistoricalIncidentIds: [],
                        historicalRelevanceAssessment: 'No historical memories retrieved.',
                      },
                    ],
                    overallConfidence: {
                      score: 0.62,
                      level: 'MEDIUM',
                      rationale: 'Limited to current window logs',
                      limitingFactors: ['No historical precedent'],
                    },
                    supportingEvidence: ['ECONNREFUSED in Loki logs'],
                    contradictingEvidence: [],
                    missingEvidence: [],
                    historicalMemoryReferences: [],
                    uncertaintyAndLimitations: ['No historical memories found in Hindsight'],
                    analysisSummary: 'Likely downstream connectivity issue without prior historical precedent.',
                  }),
                },
              },
            ],
          };
        }

        // Resolution Agent intentionally returns actions out of order to verify safety sorting
        return {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  recommendedActions: [
                    {
                      hypothesisRank: 1,
                      title: 'Failover PostgreSQL primary endpoint',
                      actionType: 'REMEDIATION',
                      stepDescription: 'Promote standby DB replica and update DNS endpoint.',
                      whyRecommended: 'Restores DB endpoint if primary host is down.',
                      riskLevel: 'HIGH',
                      risks: ['Brief write interruption during DNS propagation'],
                      reversible: false,
                      rollbackPlan: 'Requires manual re-pointing back to original primary',
                      expectedOutcome: 'Payment service connects to healthy replica',
                      verificationChecks: ['Verify HTTP 201 on POST /payments/charge'],
                    },
                    {
                      hypothesisRank: 1,
                      title: 'Verify TCP connectivity and PostgreSQL readiness',
                      actionType: 'DIAGNOSTIC',
                      stepDescription: 'Run pg_isready and inspect payment-service /health endpoint.',
                      whyRecommended: 'Non-destructive check confirms whether DB host is reachable.',
                      riskLevel: 'LOW',
                      risks: ['Read-only probe only'],
                      reversible: true,
                      rollbackPlan: 'No state changed',
                      expectedOutcome: 'Confirms network reachability vs DB process outage',
                      verificationChecks: ['curl -s http://localhost:4103/health'],
                    },
                  ],
                  verificationSteps: ['Confirm error rate drops below 1% in Grafana'],
                  safetyNotices: [],
                  uncertaintyAndLimitations: ['Requires engineer validation'],
                }),
              },
            },
          ],
        };
      },
    };

    const groq = new GroqLlmService(adapter);
    const rcaAgent = new RootCauseAnalysisAgent(groq);
    const resolutionAgent = new ResolutionAgent(groq);

    const incident = buildIncident();
    const diagnosticResult = buildDiagnostic();
    const memoryRetrievalResult = buildMemoryResult();

    const rca = await rcaAgent.analyze({
      investigationId: 'inv-nomem',
      incident,
      diagnosticResult,
      memoryRetrievalResult,
    });
    const plan = await resolutionAgent.generateResolutionPlan({
      investigationId: 'inv-nomem',
      incident,
      diagnosticResult,
      memoryRetrievalResult,
      rcaResult: rca,
    });

    expect(rca.uncertaintyAndLimitations.join(' ')).toContain('No relevant verified historical memories');
    expect(plan.requiresEngineerApproval).toBe(true);
    expect(plan.autonomousExecutionAllowed).toBe(false);
    expect(plan.recommendedActions).toHaveLength(2);
    // Safe, reversible DIAGNOSTIC action MUST be ordered first
    expect(plan.recommendedActions[0]?.actionType).toBe('DIAGNOSTIC');
    expect(plan.recommendedActions[0]?.reversible).toBe(true);
    expect(plan.recommendedActions[0]?.requiresEngineerApproval).toBe(true);
    expect(plan.recommendedActions[0]?.verificationStatus).toBe('UNVERIFIED_RECOMMENDATION');
    expect(plan.recommendedActions[1]?.actionType).toBe('REMEDIATION');
  });

  it('Scenario 3: rejects misleading historical similarity when mechanisms conflict', async () => {
    const adapter: GroqSdkAdapter = {
      createChatCompletion: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                rankedHypotheses: [
                  {
                    rank: 1,
                    title: 'PostgreSQL primary endpoint unreachable over network',
                    explanation:
                      'Even though inc-old-pool had the same alert name, it involved 100% pool exhaustion rather than ECONNREFUSED at 18% pool usage.',
                    confidence: {
                      score: 0.72,
                      level: 'MEDIUM',
                      rationale: 'Logs support ECONNREFUSED; historical pool fix does not match metrics',
                      limitingFactors: ['Misleading historical similarity'],
                    },
                    supportingEvidence: ['Loki ECONNREFUSED logs'],
                    contradictingEvidence: ['Historical inc-old-pool had 100% pool saturation vs 18% now'],
                    missingEvidence: [],
                    relatedHistoricalIncidentIds: ['inc-old-pool'],
                    historicalRelevanceAssessment:
                      'inc-old-pool is NOT directly applicable because current DB pool utilization is 18%, ruling out pool exhaustion.',
                  },
                ],
                overallConfidence: {
                  score: 0.72,
                  level: 'MEDIUM',
                  rationale: 'Historical match is misleading',
                  limitingFactors: ['Symptom overlap without mechanistic match'],
                },
                supportingEvidence: ['Loki ECONNREFUSED logs'],
                contradictingEvidence: ['Current DB pool at 18% vs historical 100%'],
                missingEvidence: [],
                historicalMemoryReferences: [
                  {
                    memoryId: 'mem-old-pool',
                    historicalIncidentId: 'inc-old-pool',
                    verificationStatus: MemoryVerificationResult.VERIFIED_SUCCESS,
                    isRelevant: false,
                    relevanceReasoning:
                      'Same alert name, but caused by missing DB index and 100% pool saturation rather than network ECONNREFUSED.',
                  },
                ],
                uncertaintyAndLimitations: ['Do not apply historical index/pool-size change blindly'],
                analysisSummary:
                  'Historical incident inc-old-pool shares symptoms but differs mechanistically; investigate network reachability.',
              }),
            },
          },
        ],
      }),
    };

    const memoryResult = buildMemoryResult({
      hasRelevantMemories: true,
      historicalIncidentIds: ['inc-old-pool'],
      importantDifferences: [
        'Historical incident was caused by database connection pool saturation, whereas current telemetry indicates network or downstream connectivity failures without DB pool exhaustion.',
      ],
      verifiedResolutions: [
        {
          memoryId: 'mem-old-pool',
          historicalIncidentId: 'inc-old-pool',
          affectedService: 'payment-service',
          incidentCategory: 'DATABASE',
          relevanceScore: 0.88,
          verificationStatus: MemoryVerificationResult.VERIFIED_SUCCESS,
          suspectedRootCause: null,
          confirmedRootCause: 'Connection pool exhaustion',
          historicalResolution: 'Increased pool size and added index',
          occurredAt: '2026-12-01T00:00:00.000Z',
          summaryText: 'Pool exhausted fixed by increasing pool size',
          differencesFromCurrentIncident: [
            'Historical incident was caused by database connection pool saturation',
          ],
          cautionNotice: 'VERIFY BEFORE APPLYING',
        },
      ],
    });

    const rcaAgent = new RootCauseAnalysisAgent(new GroqLlmService(adapter));
    const rca = await rcaAgent.analyze({
      investigationId: 'inv-misleading',
      incident: buildIncident(),
      diagnosticResult: buildDiagnostic(),
      memoryRetrievalResult: memoryResult,
    });

    expect(rca.historicalMemoryReferences[0]?.isRelevant).toBe(false);
    expect(rca.rankedHypotheses[0]?.historicalRelevanceAssessment).toContain('NOT directly applicable');
  });

  it('Scenario 4: degrades safely when Groq API fails or returns malformed output', async () => {
    const failingAdapter: GroqSdkAdapter = {
      createChatCompletion: async () => ({
        choices: [{ message: { content: 'invalid json output' } }],
      }),
    };

    const groq = new GroqLlmService(failingAdapter);
    const rcaAgent = new RootCauseAnalysisAgent(groq);
    const resolutionAgent = new ResolutionAgent(groq);

    const incident = buildIncident();
    const diagnosticResult = buildDiagnostic();
    const memoryRetrievalResult = buildMemoryResult();

    const rca = await rcaAgent.analyze({
      investigationId: 'inv-degraded',
      incident,
      diagnosticResult,
      memoryRetrievalResult,
    });
    const plan = await resolutionAgent.generateResolutionPlan({
      investigationId: 'inv-degraded',
      incident,
      diagnosticResult,
      memoryRetrievalResult,
      rcaResult: rca,
    });

    expect(rca.degraded).toBe(true);
    expect(rca.overallConfidence.level).toBe('LOW');
    expect(rca.rankedHypotheses.length).toBeGreaterThan(0);

    expect(plan.degraded).toBe(true);
    expect(plan.requiresEngineerApproval).toBe(true);
    expect(plan.autonomousExecutionAllowed).toBe(false);
    expect(plan.recommendedActions[0]?.actionType).toBe('DIAGNOSTIC');
    expect(plan.recommendedActions[0]?.reversible).toBe(true);
  });
});
