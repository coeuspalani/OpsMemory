import { z } from 'zod';
import {
  ActionRiskLevel,
  DiagnosticResult,
  Incident,
  MemoryRetrievalResult,
  RecommendedAction,
  ResolutionPlanResult,
  RootCauseAnalysisResult,
} from '@opsmemory/shared';
import { GroqLlmService, groqLlmService } from '../integrations/groq/groq.client';
import { diagnosticsTracker } from '../telemetry/diagnostics-tracker';
import { logger } from '../utils/logger';
import { setIncidentContext, setInvestigationContext } from '../utils/request-context';

export interface ResolutionAgentInput {
  investigationId: string;
  incident: Pick<
    Incident,
    'id' | 'incidentCode' | 'title' | 'alertName' | 'severity' | 'serviceName' | 'environment'
  >;
  diagnosticResult: DiagnosticResult;
  memoryRetrievalResult: MemoryRetrievalResult;
  rcaResult: RootCauseAnalysisResult;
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

const RecommendedActionLlmSchema = z.preprocess(
  (val) => {
    if (!val || typeof val !== 'object') return val;
    const obj = val as Record<string, unknown>;
    const rawType =
      typeof obj.actionType === 'string' ? obj.actionType.trim().toUpperCase() : 'DIAGNOSTIC';
    const actionType =
      rawType === 'DIAGNOSTIC' || rawType === 'MITIGATION' || rawType === 'REMEDIATION'
        ? rawType
        : 'DIAGNOSTIC';
    const rawRisk =
      typeof obj.riskLevel === 'string' ? obj.riskLevel.trim().toUpperCase() : 'LOW';
    const riskLevel =
      rawRisk === 'LOW' || rawRisk === 'MEDIUM' || rawRisk === 'HIGH' ? rawRisk : 'LOW';
    return {
      ...obj,
      hypothesisRank:
        typeof obj.hypothesisRank === 'number' && obj.hypothesisRank >= 1
          ? Math.round(obj.hypothesisRank)
          : 1,
      actionType,
      riskLevel,
      reversible: typeof obj.reversible === 'boolean' ? obj.reversible : true,
    };
  },
  z.object({
    hypothesisRank: z.number().int().min(1),
    title: z.string().trim().min(1),
    actionType: z.enum(['DIAGNOSTIC', 'MITIGATION', 'REMEDIATION']),
    stepDescription: z.string().trim().min(1),
    whyRecommended: z.string().trim().min(1),
    riskLevel: z.enum(['LOW', 'MEDIUM', 'HIGH']),
    risks: NonEmptyStringArraySchema.pipe(z.array(z.string()).min(1)),
    reversible: z.boolean(),
    rollbackPlan: z.string().trim().min(1),
    expectedOutcome: z.string().trim().min(1),
    verificationChecks: NonEmptyStringArraySchema.pipe(z.array(z.string()).min(1)),
  }),
);

export const ResolutionLlmOutputSchema = z.object({
  recommendedActions: z.array(RecommendedActionLlmSchema).min(1).max(10),
  verificationSteps: NonEmptyStringArraySchema.pipe(z.array(z.string()).min(1)),
  safetyNotices: NonEmptyStringArraySchema.default([]),
  uncertaintyAndLimitations: NonEmptyStringArraySchema.default([]),
});

type ResolutionLlmOutput = z.infer<typeof ResolutionLlmOutputSchema>;

const RISK_PRIORITY: Record<ActionRiskLevel, number> = {
  LOW: 1,
  MEDIUM: 2,
  HIGH: 3,
};

const ACTION_TYPE_PRIORITY: Record<RecommendedAction['actionType'], number> = {
  DIAGNOSTIC: 1,
  MITIGATION: 2,
  REMEDIATION: 3,
};

function buildResolutionPrompts(input: ResolutionAgentInput): {
  systemPrompt: string;
  userPrompt: string;
} {
  const systemPrompt = [
    'You are the Resolution Intelligence Agent for OpsMemory.',
    'Recommend safe, reversible troubleshooting and mitigation steps for the ranked root causes.',
    'RULES:',
    '1. NEVER execute autonomous infra changes; all steps require human SRE approval.',
    '2. NEVER mark unverified recommendations as already successful.',
    '3. Prioritize read-only DIAGNOSTIC and LOW-risk reversible actions first.',
    '4. Avoid approaches in unsuccessfulAttempts unless explaining why to avoid them.',
    '5. Output valid JSON strictly matching this exact shape:',
    '{"recommendedActions":[{"hypothesisRank":1,"title":"string","actionType":"DIAGNOSTIC|MITIGATION|REMEDIATION","stepDescription":"string","whyRecommended":"string","riskLevel":"LOW|MEDIUM|HIGH","risks":["string"],"reversible":true,"rollbackPlan":"string","expectedOutcome":"string","verificationChecks":["string"]}],"verificationSteps":["string"],"safetyNotices":["string"],"uncertaintyAndLimitations":["string"]}',
  ].join('\n');

  const payload = {
    incident: {
      incidentCode: input.incident.incidentCode,
      title: input.incident.title,
      severity: input.incident.severity,
      serviceName: input.incident.serviceName,
    },
    rcaSummary: {
      overallConfidence: input.rcaResult.overallConfidence,
      rankedHypotheses: input.rcaResult.rankedHypotheses.slice(0, 3).map((h) => ({
        rank: h.rank,
        title: h.title,
        confidenceLevel: h.confidence.level,
        supportingEvidence: h.supportingEvidence.slice(0, 3),
      })),
      missingEvidence: input.rcaResult.missingEvidence.slice(0, 3),
    },
    diagnosticsSummary: {
      affectedService: input.diagnosticResult.affectedService,
      observedAnomalies: input.diagnosticResult.observedAnomalies.slice(0, 5),
      recurringErrorPatterns: input.diagnosticResult.recurringErrorPatterns
        .slice(0, 3)
        .map((p) => `${p.count}x: ${p.sampleMessage.slice(0, 140)}`),
    },
    historicalContext: {
      verifiedResolutions: input.memoryRetrievalResult.verifiedResolutions
        .slice(0, 3)
        .map((r) => ({
          incidentId: r.historicalIncidentId,
          cause: r.confirmedRootCause,
          resolution: r.historicalResolution?.slice(0, 160) ?? null,
        })),
      unsuccessfulAttempts: input.memoryRetrievalResult.unsuccessfulAttempts
        .slice(0, 3)
        .map((r) => ({
          incidentId: r.historicalIncidentId,
          attemptedFix: r.historicalResolution?.slice(0, 160) ?? null,
        })),
      importantDifferences: input.memoryRetrievalResult.importantDifferences.slice(0, 3),
    },
  };

  const userPrompt = `Generate a prioritized, safe resolution plan for:\n${JSON.stringify(payload)}`;

  return { systemPrompt, userPrompt };
}

export class ResolutionAgent {
  constructor(private readonly llm: GroqLlmService = groqLlmService) {}

  async generateResolutionPlan(
    input: ResolutionAgentInput,
  ): Promise<ResolutionPlanResult> {
    setIncidentContext(input.incident.id);
    setInvestigationContext(input.investigationId);

    const affectedService =
      input.rcaResult.affectedService || input.incident.serviceName;

    return diagnosticsTracker.trackAgentExecution(
      {
        agentName: 'resolution_agent',
        operation: 'generate_resolution_plan',
        inputReference: `incident:${input.incident.id} (${affectedService})`,
        incidentId: input.incident.id,
        investigationId: input.investigationId,
        classifyResult: (result) =>
          result.degraded
            ? {
                outputStatus: 'FAILED',
                errorCode: 'GROQ_RESOLUTION_FAILED',
                errorMessage: result.degradedReason ?? 'Groq resolution generation failed',
              }
            : { outputStatus: 'SUCCEEDED' },
      },
      async () => {
        logger.info('Resolution Agent started', {
          incidentId: input.incident.id,
          investigationId: input.investigationId,
          affectedService,
          hypothesesCount: input.rcaResult.rankedHypotheses.length,
        });

        if (!this.llm.isConfigured()) {
          return this.buildDegradedFallback(
            input,
            affectedService,
            'Groq API is not configured (GROQ_API_KEY missing)',
          );
        }

        try {
          const { systemPrompt, userPrompt } = buildResolutionPrompts(input);
          const { data, model } = await this.llm.generateStructuredJson<ResolutionLlmOutput>({
            operationName: 'agent.resolution_intelligence',
            systemPrompt,
            userPrompt,
            schema: ResolutionLlmOutputSchema,
            temperature: 0.1,
            maxTokens: 1400,
          });

          return this.enforceSafetyAndOrder(input, affectedService, data, model);
        } catch (err) {
          const reason =
            err instanceof Error ? err.message : 'Groq LLM inference failed';
          logger.error('Resolution Agent failed; returning safe read-only fallback plan', {
            incidentId: input.incident.id,
            investigationId: input.investigationId,
            error: err,
          });
          return this.buildDegradedFallback(input, affectedService, reason);
        }
      },
    );
  }

  private enforceSafetyAndOrder(
    input: ResolutionAgentInput,
    affectedService: string,
    raw: ResolutionLlmOutput,
    model: string,
  ): ResolutionPlanResult {
    // Prioritize safe & reversible actions first:
    // 1) reversible before irreversible
    // 2) DIAGNOSTIC -> MITIGATION -> REMEDIATION
    // 3) LOW -> MEDIUM -> HIGH risk
    // 4) higher-ranked hypothesis first
    const sortedActions: RecommendedAction[] = [...raw.recommendedActions]
      .sort((a, b) => {
        if (a.reversible !== b.reversible) return a.reversible ? -1 : 1;
        const typeDiff = ACTION_TYPE_PRIORITY[a.actionType] - ACTION_TYPE_PRIORITY[b.actionType];
        if (typeDiff !== 0) return typeDiff;
        const riskDiff = RISK_PRIORITY[a.riskLevel] - RISK_PRIORITY[b.riskLevel];
        if (riskDiff !== 0) return riskDiff;
        return a.hypothesisRank - b.hypothesisRank;
      })
      .map((action, index) => ({
        ...action,
        order: index + 1,
        requiresEngineerApproval: true,
        verificationStatus: 'UNVERIFIED_RECOMMENDATION',
      }));

    const mandatoryNotices = [
      'Engineer approval is required before executing any mitigation or remediation action.',
      'No infrastructure changes were executed autonomously.',
      'All recommended actions are unverified until confirmed by an engineer after execution.',
    ];

    if (input.memoryRetrievalResult.unsuccessfulAttempts.length > 0) {
      mandatoryNotices.push(
        `${input.memoryRetrievalResult.unsuccessfulAttempts.length} previously unsuccessful troubleshooting attempt(s) were flagged in Hindsight; review before repeating similar steps.`,
      );
    }

    const safetyNotices = Array.from(new Set([...mandatoryNotices, ...raw.safetyNotices]));
    const uncertaintyAndLimitations = Array.from(
      new Set([
        ...input.rcaResult.uncertaintyAndLimitations,
        ...raw.uncertaintyAndLimitations,
      ]),
    );

    logger.info('Resolution Agent completed', {
      incidentId: input.incident.id,
      investigationId: input.investigationId,
      actionCount: sortedActions.length,
    });

    return {
      incidentId: input.incident.id,
      investigationId: input.investigationId,
      affectedService,
      requiresEngineerApproval: true,
      autonomousExecutionAllowed: false,
      recommendedActions: sortedActions,
      verificationSteps: raw.verificationSteps,
      safetyNotices,
      uncertaintyAndLimitations,
      llmModel: model,
      degraded: false,
      generatedAt: new Date().toISOString(),
    };
  }

  private buildDegradedFallback(
    input: ResolutionAgentInput,
    affectedService: string,
    degradedReason: string,
  ): ResolutionPlanResult {
    const fallbackActions: RecommendedAction[] = [
      {
        order: 1,
        hypothesisRank: 1,
        title: `Inspect live health and active faults on ${affectedService}`,
        actionType: 'DIAGNOSTIC',
        stepDescription: `Query /health and /metrics on ${affectedService} and inspect recent Loki error logs.`,
        whyRecommended:
          'LLM recommendation engine is unavailable; read-only telemetry inspection safely narrows down the failing component without mutating state.',
        riskLevel: 'LOW',
        risks: ['Minimal read-only HTTP request load on target service'],
        reversible: true,
        rollbackPlan: 'No state mutation performed; no rollback required.',
        expectedOutcome: `Confirms whether ${affectedService} is experiencing pool saturation, 5xx errors, or downstream timeouts.`,
        verificationChecks: [
          `Check service health endpoint for ${affectedService}`,
          `Verify Prometheus error rate and DB connection utilization in Grafana`,
          `Inspect Loki logs for {service="${affectedService}", level=~"error|warn"}`,
        ],
        requiresEngineerApproval: true,
        verificationStatus: 'UNVERIFIED_RECOMMENDATION',
      },
    ];

    return {
      incidentId: input.incident.id,
      investigationId: input.investigationId,
      affectedService,
      requiresEngineerApproval: true,
      autonomousExecutionAllowed: false,
      recommendedActions: fallbackActions,
      verificationSteps: fallbackActions[0]!.verificationChecks,
      safetyNotices: [
        'Engineer approval is required before executing any mitigation or remediation action.',
        'No infrastructure changes were executed autonomously.',
        `Resolution recommendations degraded due to LLM failure: ${degradedReason}`,
      ],
      uncertaintyAndLimitations: [
        ...input.rcaResult.uncertaintyAndLimitations,
        `Degraded resolution plan: ${degradedReason}`,
      ],
      llmModel: this.llm.getConfiguredModel(),
      degraded: true,
      degradedReason,
      generatedAt: new Date().toISOString(),
    };
  }
}

export const resolutionAgent = new ResolutionAgent();
