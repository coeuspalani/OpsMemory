import { z } from 'zod';
import {
  ConfidenceAssessment,
  ConfidenceLevel,
  DiagnosticResult,
  Incident,
  MemoryRetrievalResult,
  RootCauseAnalysisResult,
  RootCauseHypothesis,
} from '@opsmemory/shared';
import { GroqLlmService, groqLlmService } from '../integrations/groq/groq.client';
import { diagnosticsTracker } from '../telemetry/diagnostics-tracker';
import { logger } from '../utils/logger';
import { setIncidentContext, setInvestigationContext } from '../utils/request-context';

export interface RootCauseAnalysisInput {
  investigationId: string;
  incident: Pick<
    Incident,
    | 'id'
    | 'incidentCode'
    | 'title'
    | 'description'
    | 'alertName'
    | 'severity'
    | 'serviceName'
    | 'environment'
    | 'startedAt'
    | 'labels'
    | 'annotations'
  >;
  diagnosticResult: DiagnosticResult;
  memoryRetrievalResult: MemoryRetrievalResult;
}

const NonEmptyStringArraySchema = z.preprocess((val) => {
  if (typeof val === 'string') {
    const trimmed = val.trim();
    return trimmed.length > 0 ? [trimmed] : [];
  }
  if (Array.isArray(val)) {
    return val
      .map((item) => (typeof item === 'string' ? item.trim() : String(item ?? '').trim()))
      .filter(Boolean);
  }
  return [];
}, z.array(z.string()));

const ConfidenceAssessmentSchema = z.preprocess(
  (val) => {
    if (typeof val === 'number' && Number.isFinite(val)) {
      const clamped = Math.max(0, Math.min(1, val > 1 ? val / 100 : val));
      return {
        score: clamped,
        level: scoreToLevel(clamped),
        rationale: 'Calibrated from numeric confidence score returned by model',
        limitingFactors: [],
      };
    }
    if (val && typeof val === 'object') {
      const obj = val as Record<string, unknown>;
      const rawScore = typeof obj.score === 'number' ? obj.score : 0.5;
      const clamped = Math.max(0, Math.min(1, rawScore > 1 ? rawScore / 100 : rawScore));
      const rawLevel =
        typeof obj.level === 'string' ? obj.level.trim().toUpperCase() : scoreToLevel(clamped);
      const level =
        rawLevel === 'HIGH' || rawLevel === 'MEDIUM' || rawLevel === 'LOW'
          ? rawLevel
          : scoreToLevel(clamped);
      return {
        score: clamped,
        level,
        rationale:
          typeof obj.rationale === 'string' && obj.rationale.trim().length > 0
            ? obj.rationale.trim()
            : 'Model confidence assessment',
        limitingFactors: obj.limitingFactors ?? [],
      };
    }
    return val;
  },
  z.object({
    score: z.number().min(0).max(1),
    level: z.enum(['HIGH', 'MEDIUM', 'LOW']),
    rationale: z.string().trim().min(1),
    limitingFactors: NonEmptyStringArraySchema.default([]),
  }),
);

const RootCauseHypothesisSchema = z.preprocess(
  (val) => {
    if (!val || typeof val !== 'object') return val;
    const obj = val as Record<string, unknown>;
    const title = obj.title ?? obj.hypothesis ?? obj.cause ?? obj.name;
    const explanation =
      obj.explanation ?? obj.reasoning ?? obj.description ?? obj.summary ?? title;
    const historicalRelevanceAssessment =
      obj.historicalRelevanceAssessment ??
      obj.relevanceAssessment ??
      obj.historicalRelevance ??
      'No direct historical match confirmed from recalled context.';
    return {
      ...obj,
      rank: typeof obj.rank === 'number' && obj.rank >= 1 ? Math.round(obj.rank) : 1,
      title,
      explanation,
      historicalRelevanceAssessment,
    };
  },
  z.object({
    rank: z.number().int().min(1),
    title: z.string().trim().min(1),
    explanation: z.string().trim().min(1),
    confidence: ConfidenceAssessmentSchema,
    supportingEvidence: NonEmptyStringArraySchema.default([]),
    contradictingEvidence: NonEmptyStringArraySchema.default([]),
    missingEvidence: NonEmptyStringArraySchema.default([]),
    relatedHistoricalIncidentIds: NonEmptyStringArraySchema.default([]),
    historicalRelevanceAssessment: z.string().trim().min(1),
  }),
);

const HistoricalMemoryReferenceSchema = z.preprocess(
  (val) => {
    if (!val || typeof val !== 'object') return val;
    const obj = val as Record<string, unknown>;
    const memoryId =
      typeof obj.memoryId === 'string' && obj.memoryId.trim().length > 0
        ? obj.memoryId.trim()
        : typeof obj.id === 'string' && obj.id.trim().length > 0
          ? obj.id.trim()
          : 'memory-ref';
    const historicalIncidentId =
      typeof obj.historicalIncidentId === 'string'
        ? obj.historicalIncidentId
        : typeof obj.incidentId === 'string'
          ? obj.incidentId
          : null;
    const verificationStatus =
      typeof obj.verificationStatus === 'string' && obj.verificationStatus.trim().length > 0
        ? obj.verificationStatus.trim()
        : typeof obj.verificationResult === 'string' && obj.verificationResult.trim().length > 0
          ? obj.verificationResult.trim()
          : 'UNVERIFIED_HYPOTHESIS';
    const relevanceReasoning =
      typeof obj.relevanceReasoning === 'string' && obj.relevanceReasoning.trim().length > 0
        ? obj.relevanceReasoning.trim()
        : typeof obj.reason === 'string' && obj.reason.trim().length > 0
          ? obj.reason.trim()
          : 'Referenced from historical retrieval output';
    return {
      memoryId,
      historicalIncidentId,
      verificationStatus,
      isRelevant: typeof obj.isRelevant === 'boolean' ? obj.isRelevant : Boolean(obj.relevant),
      relevanceReasoning,
    };
  },
  z.object({
    memoryId: z.string().trim().min(1),
    historicalIncidentId: z.string().nullable(),
    verificationStatus: z.string().trim().min(1),
    isRelevant: z.boolean(),
    relevanceReasoning: z.string().trim().min(1),
  }),
);

export const RootCauseLlmOutputSchema = z.object({
  rankedHypotheses: z.array(RootCauseHypothesisSchema).min(1).max(5),
  overallConfidence: ConfidenceAssessmentSchema,
  supportingEvidence: NonEmptyStringArraySchema.default([]),
  contradictingEvidence: NonEmptyStringArraySchema.default([]),
  missingEvidence: NonEmptyStringArraySchema.default([]),
  historicalMemoryReferences: z.array(HistoricalMemoryReferenceSchema).default([]),
  uncertaintyAndLimitations: NonEmptyStringArraySchema.default([]),
  analysisSummary: z.string().trim().min(1),
});

type RootCauseLlmOutput = z.infer<typeof RootCauseLlmOutputSchema>;

function scoreToLevel(score: number): ConfidenceLevel {
  if (score >= 0.75) return 'HIGH';
  if (score >= 0.45) return 'MEDIUM';
  return 'LOW';
}

function calibrateConfidence(
  assessment: ConfidenceAssessment,
  maxAllowedScore: number,
  extraLimitingFactors: string[],
): ConfidenceAssessment {
  const cappedScore = Math.min(assessment.score, maxAllowedScore);
  const rounded = Math.round(cappedScore * 100) / 100;
  const combinedFactors = Array.from(
    new Set([...assessment.limitingFactors, ...extraLimitingFactors]),
  );

  return {
    score: rounded,
    level: scoreToLevel(rounded),
    rationale: assessment.rationale,
    limitingFactors: combinedFactors,
  };
}

function buildRcaPrompts(input: RootCauseAnalysisInput): {
  systemPrompt: string;
  userPrompt: string;
} {
  const systemPrompt = [
    'You are the Root Cause Analysis Agent for OpsMemory.',
    'Analyze the incident context, Prometheus/Loki diagnostics, and Hindsight memories.',
    'RULES:',
    '1. NEVER invent metrics, log lines, timestamps, or historical incidents.',
    '2. Separate supportingEvidence, contradictingEvidence, and missingEvidence.',
    '3. If historical symptoms match but mechanism differs, explain why it is NOT directly applicable.',
    '4. Never treat UNVERIFIED_HYPOTHESIS or VERIFIED_UNSUCCESSFUL memories as confirmed root causes.',
    '5. Calibrate confidence conservatively when telemetry is missing or conflicting.',
    '6. Output valid JSON strictly matching this exact shape (keep confidence/overallConfidence as objects, NOT bare numbers, and uncertaintyAndLimitations as a string array):',
    '{"rankedHypotheses":[{"rank":1,"title":"string","explanation":"string","confidence":{"score":0.7,"level":"HIGH|MEDIUM|LOW","rationale":"string","limitingFactors":["string"]},"supportingEvidence":["string"],"contradictingEvidence":[],"missingEvidence":[],"relatedHistoricalIncidentIds":[],"historicalRelevanceAssessment":"string"}],"overallConfidence":{"score":0.7,"level":"HIGH|MEDIUM|LOW","rationale":"string","limitingFactors":[]},"supportingEvidence":["string"],"contradictingEvidence":[],"missingEvidence":[],"historicalMemoryReferences":[{"memoryId":"string","historicalIncidentId":"string|null","verificationStatus":"string","isRelevant":true,"relevanceReasoning":"string"}],"uncertaintyAndLimitations":["string"],"analysisSummary":"string"}',
  ].join('\n');

  const compactMetrics = input.diagnosticResult.metricsRetrieved.map((m) => ({
    metricName: m.metricName,
    status: m.status,
    currentValue: m.currentValue,
    unit: m.unit,
    baselineAverage: m.baselineAverage,
    deltaPercent: m.deltaPercent,
    ...(m.errorMessage ? { errorMessage: m.errorMessage.slice(0, 140) } : {}),
  }));

  const compactLogs = input.diagnosticResult.relevantLogEntries.slice(0, 8).map((l) => ({
    timestamp: l.timestamp,
    level: l.level,
    service: l.service,
    ...(l.downstreamService ? { downstreamService: l.downstreamService } : {}),
    message: l.message.slice(0, 180),
  }));

  const compactMemoryItem = (m: MemoryRetrievalResult['verifiedResolutions'][number]) => ({
    memoryId: m.memoryId,
    historicalIncidentId: m.historicalIncidentId,
    verificationStatus: m.verificationStatus,
    confirmedRootCause: m.confirmedRootCause,
    suspectedRootCause: m.suspectedRootCause,
    historicalResolution: m.historicalResolution?.slice(0, 160) ?? null,
    differences: m.differencesFromCurrentIncident.slice(0, 2),
  });

  const payload = {
    incident: {
      incidentCode: input.incident.incidentCode,
      alertName: input.incident.alertName,
      title: input.incident.title,
      severity: input.incident.severity,
      serviceName: input.incident.serviceName,
      startedAt: input.incident.startedAt,
    },
    diagnostics: {
      metrics: compactMetrics,
      observedAnomalies: input.diagnosticResult.observedAnomalies.slice(0, 6),
      recurringErrorPatterns: input.diagnosticResult.recurringErrorPatterns.slice(0, 4),
      sampleLogs: compactLogs,
      missingInformation: input.diagnosticResult.missingInformation.slice(0, 5),
      diagnosticSummary: input.diagnosticResult.diagnosticSummary.slice(0, 320),
    },
    historicalMemories: {
      hasRelevantMemories: input.memoryRetrievalResult.hasRelevantMemories,
      degraded: input.memoryRetrievalResult.degraded,
      verifiedResolutions: input.memoryRetrievalResult.verifiedResolutions.slice(0, 4).map(compactMemoryItem),
      unsuccessfulAttempts: input.memoryRetrievalResult.unsuccessfulAttempts.slice(0, 3).map(compactMemoryItem),
      unconfirmedHypotheses: input.memoryRetrievalResult.unconfirmedHypotheses.slice(0, 3).map(compactMemoryItem),
      importantDifferences: input.memoryRetrievalResult.importantDifferences.slice(0, 4),
    },
  };

  const userPrompt = [
    'Perform a calibrated Root Cause Analysis for this incident using ONLY the JSON evidence below:',
    JSON.stringify(payload),
  ].join('\n\n');

  return { systemPrompt, userPrompt };
}

export class RootCauseAnalysisAgent {
  constructor(private readonly llm: GroqLlmService = groqLlmService) {}

  async analyze(input: RootCauseAnalysisInput): Promise<RootCauseAnalysisResult> {
    setIncidentContext(input.incident.id);
    setInvestigationContext(input.investigationId);

    const affectedService =
      input.diagnosticResult.affectedService || input.incident.serviceName;

    return diagnosticsTracker.trackAgentExecution(
      {
        agentName: 'root_cause_analysis_agent',
        operation: 'analyze_root_cause',
        inputReference: `incident:${input.incident.id} (${affectedService})`,
        incidentId: input.incident.id,
        investigationId: input.investigationId,
        classifyResult: (result) =>
          result.degraded
            ? {
                outputStatus: 'FAILED',
                errorCode: 'GROQ_ANALYSIS_FAILED',
                errorMessage: result.degradedReason ?? 'Groq RCA inference failed',
              }
            : { outputStatus: 'SUCCEEDED' },
      },
      async () => {
        logger.info('Root Cause Analysis Agent started', {
          incidentId: input.incident.id,
          investigationId: input.investigationId,
          affectedService,
          anomalyCount: input.diagnosticResult.observedAnomalies.length,
          memoryCount: input.memoryRetrievalResult.retrievedMemories.length,
        });

        if (!this.llm.isConfigured()) {
          return this.buildDegradedFallback(
            input,
            affectedService,
            'Groq API is not configured (GROQ_API_KEY missing)',
          );
        }

        try {
          const { systemPrompt, userPrompt } = buildRcaPrompts(input);
          const { data, model } = await this.llm.generateStructuredJson<RootCauseLlmOutput>({
            operationName: 'agent.root_cause_analysis',
            systemPrompt,
            userPrompt,
            schema: RootCauseLlmOutputSchema,
            temperature: 0.1,
            maxTokens: 1500,
          });

          return this.postProcessAndCalibrate(input, affectedService, data, model);
        } catch (err) {
          const reason =
            err instanceof Error ? err.message : 'Groq LLM inference failed';
          logger.error('Root Cause Analysis Agent failed; returning degraded deterministic fallback', {
            incidentId: input.incident.id,
            investigationId: input.investigationId,
            error: err,
          });
          return this.buildDegradedFallback(input, affectedService, reason);
        }
      },
    );
  }

  private postProcessAndCalibrate(
    input: RootCauseAnalysisInput,
    affectedService: string,
    raw: RootCauseLlmOutput,
    model: string,
  ): RootCauseAnalysisResult {
    const extraLimitingFactors: string[] = [];
    let maxAllowedScore = 0.95;

    if (input.diagnosticResult.missingInformation.length > 0) {
      maxAllowedScore = Math.min(maxAllowedScore, 0.72);
      extraLimitingFactors.push(
        `Missing telemetry from ${input.diagnosticResult.missingInformation
          .map((m) => `${m.source}:${m.item}`)
          .slice(0, 3)
          .join(', ')}`,
      );
    }

    if (raw.contradictingEvidence.length > 0) {
      maxAllowedScore = Math.min(maxAllowedScore, 0.74);
      extraLimitingFactors.push('Conflicting or contradicting evidence present across telemetry or history');
    }

    if (!input.memoryRetrievalResult.hasRelevantMemories) {
      maxAllowedScore = Math.min(maxAllowedScore, 0.78);
      extraLimitingFactors.push('No relevant verified historical memories available for corroboration');
    }

    if (input.memoryRetrievalResult.importantDifferences.length > 0) {
      extraLimitingFactors.push(
        'Mechanistic differences detected between recalled historical incidents and current telemetry',
      );
    }

    const calibratedHypotheses: RootCauseHypothesis[] = [...raw.rankedHypotheses]
      .map((h) => {
        const hypLimit = h.contradictingEvidence.length > 0 ? Math.min(maxAllowedScore, 0.7) : maxAllowedScore;
        return {
          ...h,
          confidence: calibrateConfidence(h.confidence, hypLimit, extraLimitingFactors),
        };
      })
      .sort((a, b) => b.confidence.score - a.confidence.score)
      .map((h, idx) => ({ ...h, rank: idx + 1 }));

    const topScore = calibratedHypotheses[0]?.confidence.score ?? raw.overallConfidence.score;
    const overallConfidence = calibrateConfidence(
      raw.overallConfidence,
      Math.min(maxAllowedScore, topScore),
      extraLimitingFactors,
    );

    const missingFromDiagnostics = input.diagnosticResult.missingInformation.map(
      (m) => `${m.source}:${m.item} (${m.reason})`,
    );
    const missingEvidence = Array.from(
      new Set([...raw.missingEvidence, ...missingFromDiagnostics]),
    );

    const uncertaintyAndLimitations = Array.from(
      new Set([
        ...raw.uncertaintyAndLimitations,
        ...extraLimitingFactors,
      ]),
    );

    logger.info('Root Cause Analysis Agent completed', {
      incidentId: input.incident.id,
      investigationId: input.investigationId,
      hypothesisCount: calibratedHypotheses.length,
      overallConfidence: overallConfidence.score,
      overallLevel: overallConfidence.level,
    });

    return {
      incidentId: input.incident.id,
      investigationId: input.investigationId,
      affectedService,
      rankedHypotheses: calibratedHypotheses,
      overallConfidence,
      supportingEvidence: raw.supportingEvidence,
      contradictingEvidence: raw.contradictingEvidence,
      missingEvidence,
      historicalMemoryReferences: raw.historicalMemoryReferences,
      uncertaintyAndLimitations,
      analysisSummary: raw.analysisSummary,
      llmModel: model,
      degraded: false,
      generatedAt: new Date().toISOString(),
    };
  }

  private buildDegradedFallback(
    input: RootCauseAnalysisInput,
    affectedService: string,
    degradedReason: string,
  ): RootCauseAnalysisResult {
    const anomalies = input.diagnosticResult.observedAnomalies;
    const missingEvidence = input.diagnosticResult.missingInformation.map(
      (m) => `${m.source}:${m.item} (${m.reason})`,
    );

    const fallbackHypotheses: RootCauseHypothesis[] =
      anomalies.length > 0
        ? anomalies.slice(0, 3).map((anomaly, index) => ({
            rank: index + 1,
            title: `Observed anomaly: ${anomaly.code}`,
            explanation: `${anomaly.description} Observed ${anomaly.observedValue} vs ${anomaly.baselineOrThreshold}.`,
            confidence: {
              score: 0.35,
              level: 'LOW',
              rationale:
                'Deterministic fallback from raw telemetry anomalies; LLM reasoning unavailable.',
              limitingFactors: [degradedReason],
            },
            supportingEvidence: [
              `${anomaly.metricOrSource}: ${anomaly.observedValue} (${anomaly.detectedAt})`,
            ],
            contradictingEvidence: [],
            missingEvidence,
            relatedHistoricalIncidentIds: input.memoryRetrievalResult.historicalIncidentIds,
            historicalRelevanceAssessment:
              'Automated historical relevance synthesis unavailable while LLM is degraded.',
          }))
        : [
            {
              rank: 1,
              title: `Unconfirmed degradation on ${affectedService}`,
              explanation: `Incident "${input.incident.title}" triggered, but LLM analysis is unavailable and no metric threshold anomalies were confirmed.`,
              confidence: {
                score: 0.2,
                level: 'LOW',
                rationale: 'Insufficient diagnostic anomalies and LLM inference unavailable.',
                limitingFactors: [degradedReason],
              },
              supportingEvidence: [`Alert triggered: ${input.incident.alertName}`],
              contradictingEvidence: [],
              missingEvidence,
              relatedHistoricalIncidentIds: input.memoryRetrievalResult.historicalIncidentIds,
              historicalRelevanceAssessment:
                'Automated historical relevance synthesis unavailable while LLM is degraded.',
            },
          ];

    return {
      incidentId: input.incident.id,
      investigationId: input.investigationId,
      affectedService,
      rankedHypotheses: fallbackHypotheses,
      overallConfidence: {
        score: fallbackHypotheses[0]?.confidence.score ?? 0.2,
        level: 'LOW',
        rationale: `Degraded analysis fallback due to Groq failure: ${degradedReason}`,
        limitingFactors: [degradedReason, ...missingEvidence],
      },
      supportingEvidence: anomalies.map(
        (a) => `${a.code}: ${a.observedValue} (${a.baselineOrThreshold})`,
      ),
      contradictingEvidence: [],
      missingEvidence,
      historicalMemoryReferences: input.memoryRetrievalResult.retrievedMemories.map((m) => ({
        memoryId: m.memoryId,
        historicalIncidentId: m.historicalIncidentId,
        verificationStatus: m.verificationStatus,
        isRelevant: false,
        relevanceReasoning: 'Requires manual SRE review while LLM inference is degraded.',
      })),
      uncertaintyAndLimitations: [
        `LLM Root Cause Analysis degraded: ${degradedReason}`,
        ...input.memoryRetrievalResult.importantDifferences,
      ],
      analysisSummary: `Degraded RCA for ${affectedService}: LLM synthesis failed (${degradedReason}). Surfaced ${anomalies.length} deterministic telemetry anomalies for SRE review.`,
      llmModel: this.llm.getConfiguredModel(),
      degraded: true,
      degradedReason,
      generatedAt: new Date().toISOString(),
    };
  }
}

export const rootCauseAnalysisAgent = new RootCauseAnalysisAgent();
