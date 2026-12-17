import {
  ConstructedMemoryQuery,
  DiagnosticResult,
  HistoricalMemoryFinding,
  Incident,
  MemoryRetrievalResult,
  MemoryVerificationResult,
  RecalledMemoryItem,
  RecurringOperationalPattern,
} from '@opsmemory/shared';
import { OpsMemoryEngine, memoryService } from '../services/memory/memory.service';
import { diagnosticsTracker } from '../telemetry/diagnostics-tracker';
import { logger } from '../utils/logger';
import { setIncidentContext, setInvestigationContext } from '../utils/request-context';

export interface MemoryRetrievalAgentInput {
  tenantId: string;
  userId?: string;
  investigationId: string;
  incident: Pick<
    Incident,
    'id' | 'incidentCode' | 'title' | 'description' | 'alertName' | 'severity' | 'serviceName' | 'environment'
  >;
  diagnosticResult: DiagnosticResult;
  userQuestion?: string;
  includePatternReflection?: boolean;
  limit?: number;
}

interface SignalProfile {
  hasDbPoolSaturation: boolean;
  hasNetworkOrDownstreamIssue: boolean;
  hasDeploymentOrCodeRegression: boolean;
  hasCpuOrMemoryPressure: boolean;
}

function detectCurrentSignals(
  incident: MemoryRetrievalAgentInput['incident'],
  diagnostic: DiagnosticResult,
): SignalProfile {
  const anomalyCodes = new Set(diagnostic.observedAnomalies.map((a) => a.code));
  const combinedText = [
    incident.title,
    incident.description,
    diagnostic.diagnosticSummary,
    ...diagnostic.relevantLogEntries.map((l) => l.message),
  ]
    .join(' ')
    .toLowerCase();

  return {
    hasDbPoolSaturation:
      anomalyCodes.has('DB_CONNECTION_EXHAUSTION') ||
      /pool exhaust|connections in use|db_connection_utilization/i.test(combinedText),
    hasNetworkOrDownstreamIssue:
      anomalyCodes.has('DOWNSTREAM_FAILURE_DETECTED') ||
      /econnrefused|etimedout|dns|network|socket hang up|502|504|downstream/i.test(combinedText),
    hasDeploymentOrCodeRegression:
      /deploy|release|rollout|version|v\d+\.\d+|regression|bug|nullpointer|syntaxerror|typeerror/i.test(
        combinedText,
      ),
    hasCpuOrMemoryPressure:
      anomalyCodes.has('HIGH_CPU_UTILIZATION') ||
      anomalyCodes.has('HIGH_MEMORY_UTILIZATION') ||
      /oom|out of memory|cpu saturation|heap limit/i.test(combinedText),
  };
}

function detectMemorySignals(memory: RecalledMemoryItem): SignalProfile {
  const text = [
    memory.text,
    memory.confirmedRootCause ?? '',
    memory.suspectedRootCause ?? '',
    memory.resolution ?? '',
  ]
    .join(' ')
    .toLowerCase();

  return {
    hasDbPoolSaturation: /pool exhaust|pool size|max_connections|connection leak|connection pool/i.test(
      text,
    ),
    hasNetworkOrDownstreamIssue:
      /econnrefused|etimedout|network|dns|firewall|tls|gateway|downstream|connectivity/i.test(
        text,
      ),
    hasDeploymentOrCodeRegression:
      /deploy|release|rollout|rollback|application bug|code change|regression|migration/i.test(
        text,
      ),
    hasCpuOrMemoryPressure: /cpu|memory leak|oom|heap|rss/i.test(text),
  };
}

function compareHistoricalVsCurrent(
  memory: RecalledMemoryItem,
  incident: MemoryRetrievalAgentInput['incident'],
  diagnostic: DiagnosticResult,
): { differences: string[]; cautionNotice: string | null } {
  const differences: string[] = [];
  const currentSignals = detectCurrentSignals(incident, diagnostic);
  const historicalSignals = detectMemorySignals(memory);

  if (
    memory.affectedService &&
    memory.affectedService.toLowerCase() !== diagnostic.affectedService.toLowerCase()
  ) {
    differences.push(
      `Historical incident affected "${memory.affectedService}", whereas current incident affects "${diagnostic.affectedService}".`,
    );
  }

  if (historicalSignals.hasDbPoolSaturation && currentSignals.hasNetworkOrDownstreamIssue && !currentSignals.hasDbPoolSaturation) {
    differences.push(
      'Historical incident was caused by database connection pool saturation, whereas current telemetry indicates network or downstream connectivity failures without DB pool exhaustion.',
    );
  }

  if (historicalSignals.hasNetworkOrDownstreamIssue && currentSignals.hasDbPoolSaturation && !currentSignals.hasNetworkOrDownstreamIssue) {
    differences.push(
      'Historical incident involved network/connectivity errors, whereas current Prometheus metrics show local DB connection pool saturation.',
    );
  }

  if (historicalSignals.hasDeploymentOrCodeRegression && !currentSignals.hasDeploymentOrCodeRegression) {
    differences.push(
      'Historical incident was tied to a deployment or application code regression; no deployment or code-regression signal is present in current evidence.',
    );
  }

  if (!historicalSignals.hasDeploymentOrCodeRegression && currentSignals.hasDeploymentOrCodeRegression) {
    differences.push(
      'Current incident evidence mentions a recent deployment or code error that was not part of the historical incident.',
    );
  }

  if (historicalSignals.hasCpuOrMemoryPressure && !currentSignals.hasCpuOrMemoryPressure) {
    differences.push(
      'Historical incident exhibited CPU/memory resource pressure, whereas current resource utilization metrics are within normal thresholds.',
    );
  }

  if (diagnostic.missingInformation.length > 0) {
    differences.push(
      `Current investigation has incomplete telemetry (${diagnostic.missingInformation
        .map((m) => `${m.source}:${m.item}`)
        .slice(0, 3)
        .join(', ')}), so root-cause equivalence cannot be confirmed blindly.`,
    );
  }

  let cautionNotice: string | null = null;
  if (memory.verificationResult === MemoryVerificationResult.VERIFIED_UNSUCCESSFUL) {
    cautionNotice =
      'DO NOT RECOMMEND AS A FIX: This historical approach was verified as unsuccessful.';
  } else if (memory.verificationResult === MemoryVerificationResult.UNVERIFIED_HYPOTHESIS) {
    cautionNotice =
      'UNVERIFIED HYPOTHESIS: Historical root cause was never confirmed by an engineer; treat as an investigative lead only.';
  } else if (differences.length > 0) {
    cautionNotice =
      'VERIFY BEFORE APPLYING: Similar symptoms were observed, but mechanistic differences exist between the historical incident and current telemetry.';
  }

  return { differences, cautionNotice };
}

function constructMemoryQuery(
  incident: MemoryRetrievalAgentInput['incident'],
  diagnostic: DiagnosticResult,
  userQuestion?: string,
): ConstructedMemoryQuery {
  const affectedService = diagnostic.affectedService || incident.serviceName;

  const symptomSet = new Set<string>();
  if (incident.alertName) symptomSet.add(incident.alertName);
  if (incident.title) symptomSet.add(incident.title);
  for (const anomaly of diagnostic.observedAnomalies) {
    symptomSet.add(`${anomaly.code}: ${anomaly.observedValue}`);
  }

  const errorDescriptions = Array.from(
    new Set(diagnostic.recurringErrorPatterns.map((p) => p.sampleMessage)),
  ).slice(0, 6);

  if (errorDescriptions.length === 0) {
    for (const entry of diagnostic.relevantLogEntries.slice(0, 4)) {
      if (entry.level.toLowerCase() === 'error' || entry.level.toLowerCase() === 'warn') {
        errorDescriptions.push(entry.message);
      }
    }
  }

  const diagnosticEvidence = diagnostic.metricsRetrieved
    .filter((m) => m.status === 'ok' && m.currentValue !== null)
    .filter((m) =>
      diagnostic.observedAnomalies.some((a) => a.metricOrSource === m.metricName) ||
      m.metricName === 'db_connection_utilization_percent' ||
      m.metricName === 'http_5xx_error_rate_percent' ||
      m.metricName === 'http_latency_p95_seconds',
    )
    .map(
      (m) =>
        `${m.metricName}=${m.currentValue}${m.unit}${m.baselineAverage !== null ? ` (baseline=${m.baselineAverage}${m.unit})` : ''}`,
    )
    .slice(0, 8);

  return {
    affectedService,
    symptoms: Array.from(symptomSet).slice(0, 10),
    errorDescriptions,
    diagnosticEvidence,
    ...(userQuestion?.trim() ? { userQuestion: userQuestion.trim() } : {}),
  };
}

function toHistoricalFinding(
  item: RecalledMemoryItem,
  incident: MemoryRetrievalAgentInput['incident'],
  diagnostic: DiagnosticResult,
): HistoricalMemoryFinding {
  const { differences, cautionNotice } = compareHistoricalVsCurrent(
    item,
    incident,
    diagnostic,
  );

  return {
    memoryId: item.id,
    historicalIncidentId: item.incidentId ?? null,
    affectedService: item.affectedService ?? null,
    incidentCategory: item.incidentCategory ?? null,
    relevanceScore: item.score,
    verificationStatus: item.verificationResult,
    suspectedRootCause: item.suspectedRootCause ?? null,
    confirmedRootCause:
      item.verificationResult === MemoryVerificationResult.UNVERIFIED_HYPOTHESIS
        ? null
        : (item.confirmedRootCause ?? null),
    historicalResolution: item.resolution ?? null,
    occurredAt: item.occurredAt ?? null,
    summaryText: item.text,
    differencesFromCurrentIncident: differences,
    cautionNotice,
  };
}

function extractRecurringPatterns(
  findings: HistoricalMemoryFinding[],
  reflectionSynthesis: string | null,
  reflectionIncidentIds: string[],
): RecurringOperationalPattern[] {
  const patterns: RecurringOperationalPattern[] = [];

  if (reflectionSynthesis && reflectionSynthesis.trim().length > 0) {
    patterns.push({
      source: 'hindsight_reflect',
      pattern: reflectionSynthesis.trim(),
      relatedIncidentIds: reflectionIncidentIds,
    });
  }

  // Group recurring confirmed root causes or recurring failed resolutions across recalled items
  const byCategoryAndCause = new Map<
    string,
    { label: string; count: number; incidentIds: Set<string> }
  >();

  for (const finding of findings) {
    const keyCause =
      finding.confirmedRootCause ||
      finding.suspectedRootCause ||
      finding.incidentCategory;
    if (!keyCause) continue;

    const normalizedKey = keyCause.toLowerCase();
    const existing = byCategoryAndCause.get(normalizedKey);
    if (existing) {
      existing.count += 1;
      if (finding.historicalIncidentId) {
        existing.incidentIds.add(finding.historicalIncidentId);
      }
    } else {
      const ids = new Set<string>();
      if (finding.historicalIncidentId) ids.add(finding.historicalIncidentId);
      byCategoryAndCause.set(normalizedKey, {
        label: keyCause,
        count: 1,
        incidentIds: ids,
      });
    }
  }

  for (const cluster of byCategoryAndCause.values()) {
    if (cluster.count >= 2) {
      patterns.push({
        source: 'memory_cluster',
        pattern: `Recurring pattern (${cluster.count} incidents): ${cluster.label}`,
        occurrenceCount: cluster.count,
        relatedIncidentIds: Array.from(cluster.incidentIds),
      });
    }
  }

  return patterns;
}

export class MemoryRetrievalAgent {
  constructor(private readonly memory: OpsMemoryEngine = memoryService) {}

  async retrieveRelevantMemories(
    input: MemoryRetrievalAgentInput,
  ): Promise<MemoryRetrievalResult> {
    setIncidentContext(input.incident.id);
    setInvestigationContext(input.investigationId);

    return diagnosticsTracker.trackAgentExecution(
      {
        agentName: 'memory_retrieval_agent',
        operation: 'retrieve_relevant_memories',
        inputReference: `incident:${input.incident.id} (${input.incident.serviceName})`,
        incidentId: input.incident.id,
        investigationId: input.investigationId,
        classifyResult: (result) =>
          result.degraded
            ? {
                outputStatus: 'DEGRADED',
                errorCode: 'HINDSIGHT_UNAVAILABLE',
                errorMessage: result.degradedReason ?? 'Hindsight recall degraded',
              }
            : { outputStatus: 'SUCCEEDED' },
      },
      async () => {
        const queryConstructed = constructMemoryQuery(
      input.incident,
      input.diagnosticResult,
      input.userQuestion,
    );

    logger.info('Memory Retrieval Agent querying Hindsight', {
      incidentId: input.incident.id,
      investigationId: input.investigationId,
      affectedService: queryConstructed.affectedService,
      symptomCount: queryConstructed.symptoms.length,
      errorDescriptionCount: queryConstructed.errorDescriptions.length,
    });

    let recallDegraded = false;
    let degradedReason: string | undefined;
    let reflectionSummary: string | null = null;
    let reflectionIncidentIds: string[] = [];

    let recalledItems: RecalledMemoryItem[] = [];

    try {
      const recallResult = await this.memory.recallRelevantMemories({
        tenantId: input.tenantId,
        userId: input.userId,
        affectedService: queryConstructed.affectedService,
        symptoms: queryConstructed.symptoms,
        errorDescriptions: queryConstructed.errorDescriptions,
        diagnosticEvidence: queryConstructed.diagnosticEvidence,
        userQuestion: queryConstructed.userQuestion,
        budget: 'mid',
        limit: input.limit ?? 10,
        includeUnsuccessful: true,
      });

      recalledItems = recallResult.memories;
      if (recallResult.degraded) {
        recallDegraded = true;
        degradedReason = recallResult.degradedReason;
      }
    } catch (err) {
      recallDegraded = true;
      degradedReason =
        err instanceof Error ? err.message : 'Unexpected Hindsight recall failure';
      logger.error('Memory Retrieval Agent recall threw unexpected error; continuing safely', {
        incidentId: input.incident.id,
        investigationId: input.investigationId,
        error: err,
      });
    }

    const shouldReflect =
      (input.includePatternReflection ?? true) && !recallDegraded;

    if (shouldReflect) {
      try {
        const reflectResult = await this.memory.reflectOnPatterns({
          tenantId: input.tenantId,
          userId: input.userId,
          affectedService: queryConstructed.affectedService,
          topic: `${input.incident.alertName} / ${queryConstructed.symptoms.slice(0, 3).join(', ')}`,
          budget: 'low',
          includeFacts: true,
        });

        if (!reflectResult.degraded && reflectResult.synthesis.trim().length > 0) {
          reflectionSummary = reflectResult.synthesis;
          reflectionIncidentIds = reflectResult.supportingMemories
            .map((m) => m.incidentId)
            .filter((id): id is string => Boolean(id));
        }
      } catch (err) {
        logger.warn('Memory Retrieval Agent reflection failed; continuing with recalled facts', {
          incidentId: input.incident.id,
          investigationId: input.investigationId,
          error: err,
        });
      }
    }

    const sortedFindings = recalledItems
      .map((item) => toHistoricalFinding(item, input.incident, input.diagnosticResult))
      .sort((a, b) => b.relevanceScore - a.relevanceScore);

    const verifiedResolutions = sortedFindings.filter(
      (f) => f.verificationStatus === MemoryVerificationResult.VERIFIED_SUCCESS,
    );
    const unsuccessfulAttempts = sortedFindings.filter(
      (f) => f.verificationStatus === MemoryVerificationResult.VERIFIED_UNSUCCESSFUL,
    );
    const unconfirmedHypotheses = sortedFindings.filter(
      (f) => f.verificationStatus === MemoryVerificationResult.UNVERIFIED_HYPOTHESIS,
    );

    const recurringOperationalPatterns = extractRecurringPatterns(
      sortedFindings,
      reflectionSummary,
      reflectionIncidentIds,
    );

    const historicalIncidentIds = Array.from(
      new Set(
        sortedFindings
          .map((f) => f.historicalIncidentId)
          .filter((id): id is string => Boolean(id)),
      ),
    );

    const confirmedRootCauses = Array.from(
      new Set(
        verifiedResolutions
          .map((f) => f.confirmedRootCause)
          .filter((cause): cause is string => Boolean(cause)),
      ),
    );

    const historicalResolutions = Array.from(
      new Set(
        verifiedResolutions
          .map((f) => f.historicalResolution)
          .filter((res): res is string => Boolean(res)),
      ),
    );

    const importantDifferences = Array.from(
      new Set(sortedFindings.flatMap((f) => f.differencesFromCurrentIncident)),
    );

    const hasRelevantMemories = sortedFindings.length > 0;
    const retrievalSummary = this.buildSummary({
      affectedService: queryConstructed.affectedService,
      total: sortedFindings.length,
      verifiedCount: verifiedResolutions.length,
      unsuccessfulCount: unsuccessfulAttempts.length,
      unconfirmedCount: unconfirmedHypotheses.length,
      patternCount: recurringOperationalPatterns.length,
      differenceCount: importantDifferences.length,
      degraded: recallDegraded,
      degradedReason,
    });

    logger.info('Memory Retrieval Agent completed', {
      incidentId: input.incident.id,
      investigationId: input.investigationId,
      totalMemories: sortedFindings.length,
      verifiedCount: verifiedResolutions.length,
      unsuccessfulCount: unsuccessfulAttempts.length,
      unconfirmedCount: unconfirmedHypotheses.length,
      degraded: recallDegraded,
    });

    return {
      incidentId: input.incident.id,
      investigationId: input.investigationId,
      affectedService: queryConstructed.affectedService,
      queryConstructed,
      retrievedMemories: sortedFindings,
      verifiedResolutions,
      unsuccessfulAttempts,
      unconfirmedHypotheses,
      recurringOperationalPatterns,
      historicalIncidentIds,
      confirmedRootCauses,
      historicalResolutions,
      importantDifferences,
      reflectionSummary,
      hasRelevantMemories,
      degraded: recallDegraded,
      ...(degradedReason ? { degradedReason } : {}),
      retrievalSummary,
      generatedAt: new Date().toISOString(),
    };
      },
    );
  }

  private buildSummary(params: {
    affectedService: string;
    total: number;
    verifiedCount: number;
    unsuccessfulCount: number;
    unconfirmedCount: number;
    patternCount: number;
    differenceCount: number;
    degraded: boolean;
    degradedReason?: string;
  }): string {
    if (params.degraded) {
      return `Hindsight memory retrieval degraded for "${params.affectedService}": ${params.degradedReason ?? 'memory service unavailable'}. Investigation continues using live diagnostics only.`;
    }
    if (params.total === 0) {
      return `No relevant historical memories found for "${params.affectedService}". Treat this as a novel or unrecorded incident pattern.`;
    }
    return [
      `Retrieved ${params.total} historical memories for "${params.affectedService}":`,
      `${params.verifiedCount} verified resolution(s), ${params.unsuccessfulCount} unsuccessful attempt(s), ${params.unconfirmedCount} unconfirmed hypothesis(es).`,
      `Identified ${params.patternCount} recurring pattern(s) and ${params.differenceCount} contextual difference(s) requiring verification before applying historical fixes.`,
    ].join(' ');
  }
}

export const memoryRetrievalAgent = new MemoryRetrievalAgent();
