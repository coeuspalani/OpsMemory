import {
  DiagnosticResult,
  EngineeringFeedback,
  Incident,
  IncidentStatus,
  Investigation,
  InvestigationStatus,
  InvestigationStep,
  InvestigationStepStatus,
  InvestigationStepType,
  MemoryRetrievalResult,
  OrchestratedInvestigationResult,
  SubmitFeedbackInput,
} from '@opsmemory/shared';
import { getEnvConfig } from '../config/env';
import { incidentRepository } from '../db/repositories/incident.repository';
import {
  InvestigationStore,
  investigationRepository,
} from '../db/repositories/investigation.repository';
import { LearningService, learningService } from '../services/learning/learning.service';
import { diagnosticsTracker } from '../telemetry/diagnostics-tracker';
import { AppError } from '../utils/app-error';
import { logger } from '../utils/logger';
import { setIncidentContext, setInvestigationContext } from '../utils/request-context';
import { withRetry, withTimeout } from '../utils/resilience';
import { DiagnosticAgent, diagnosticAgent } from './diagnostic.agent';
import {
  MemoryRetrievalAgent,
  memoryRetrievalAgent,
} from './memory-retrieval.agent';
import { ResolutionAgent, resolutionAgent } from './resolution.agent';
import {
  RootCauseAnalysisAgent,
  rootCauseAnalysisAgent,
} from './root-cause-analysis.agent';

export interface IncidentStorePort {
  findById(id: string): Promise<Incident | null>;
  updateStatus(
    id: string,
    targetStatus: IncidentStatus,
    reason?: string,
  ): Promise<Incident>;
}

export interface OrchestratorDeps {
  diagnostic?: DiagnosticAgent;
  memoryRetrieval?: MemoryRetrievalAgent;
  rca?: RootCauseAnalysisAgent;
  resolution?: ResolutionAgent;
  learning?: LearningService;
  investigationStore?: InvestigationStore;
  incidentStore?: IncidentStorePort;
}

function buildUnavailableDiagnosticFallback(
  incident: Incident,
  investigationId: string,
  errorMessage: string,
): DiagnosticResult {
  return {
    incidentId: incident.id,
    investigationId,
    affectedService: incident.serviceName,
    timeWindow: {
      start: incident.startedAt,
      end: new Date().toISOString(),
      baselineStart: incident.startedAt,
      baselineEnd: incident.startedAt,
      stepSeconds: 15,
    },
    metricsRetrieved: [],
    relevantLogEntries: [],
    recurringErrorPatterns: [],
    observedAnomalies: [],
    evidenceTimestamps: [],
    missingInformation: [
      { source: 'prometheus', item: 'all_metrics', reason: errorMessage },
      { source: 'loki', item: 'service_logs', reason: errorMessage },
    ],
    diagnosticSummary: `Diagnostic stage failed: ${errorMessage}. No metrics or logs available.`,
    generatedAt: new Date().toISOString(),
  };
}

function buildUnavailableMemoryFallback(
  incident: Incident,
  investigationId: string,
  errorMessage: string,
): MemoryRetrievalResult {
  return {
    incidentId: incident.id,
    investigationId,
    affectedService: incident.serviceName,
    queryConstructed: {
      affectedService: incident.serviceName,
      symptoms: [incident.alertName, incident.title],
      errorDescriptions: [],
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
    degraded: true,
    degradedReason: errorMessage,
    retrievalSummary: `Memory retrieval failed: ${errorMessage}. Continuing with live evidence only.`,
    generatedAt: new Date().toISOString(),
  };
}

export class AgentOrchestrator {
  private readonly diagnostic: DiagnosticAgent;
  private readonly memoryRetrieval: MemoryRetrievalAgent;
  private readonly rca: RootCauseAnalysisAgent;
  private readonly resolution: ResolutionAgent;
  private readonly learning: LearningService;
  private readonly investigationStore: InvestigationStore;
  private readonly incidentStore: IncidentStorePort;

  private readonly inFlightByIncident = new Map<
    string,
    Promise<OrchestratedInvestigationResult>
  >();

  constructor(deps: OrchestratorDeps = {}) {
    this.diagnostic = deps.diagnostic ?? diagnosticAgent;
    this.memoryRetrieval = deps.memoryRetrieval ?? memoryRetrievalAgent;
    this.rca = deps.rca ?? rootCauseAnalysisAgent;
    this.resolution = deps.resolution ?? resolutionAgent;
    this.learning = deps.learning ?? learningService;
    this.investigationStore = deps.investigationStore ?? investigationRepository;
    this.incidentStore = deps.incidentStore ?? incidentRepository;
  }

  /**
   * Starts a new incident investigation or returns the active one if already running,
   * preventing duplicate investigation execution for the same incident.
   */
  async investigateIncident(params: {
    incidentId: string;
    tenantId?: string;
    triggerSource?: 'AUTO' | 'CHAT' | 'MANUAL';
    userId?: string;
    userQuestion?: string;
  }): Promise<OrchestratedInvestigationResult> {
    const existingPromise = this.inFlightByIncident.get(params.incidentId);
    if (existingPromise) {
      logger.info('Deduplicating concurrent investigation request for active incident', {
        incidentId: params.incidentId,
      });
      const activeResult = await existingPromise;
      return { ...activeResult, deduplicated: true };
    }

    const promise = this.startOrAttachInvestigation(params);
    this.inFlightByIncident.set(params.incidentId, promise);

    try {
      return await promise;
    } finally {
      this.inFlightByIncident.delete(params.incidentId);
    }
  }

  private async startOrAttachInvestigation(params: {
    incidentId: string;
    tenantId?: string;
    triggerSource?: 'AUTO' | 'CHAT' | 'MANUAL';
    userId?: string;
    userQuestion?: string;
  }): Promise<OrchestratedInvestigationResult> {
    const incident = await this.incidentStore.findById(params.incidentId);
    if (!incident) {
      throw AppError.notFound(`Incident ${params.incidentId} not found`);
    }

    setIncidentContext(incident.id);

    const tenantId = params.tenantId?.trim() || getEnvConfig().DEFAULT_TENANT_ID;
    const triggerSource = params.triggerSource ?? 'AUTO';

    const { created, investigation, timeline } =
      await this.investigationStore.createOrGetActive({
        incidentId: incident.id,
        tenantId,
        triggerSource,
      });

    setInvestigationContext(investigation.id);

    if (!created) {
      logger.info('Active investigation already exists for incident; returning existing state', {
        incidentId: incident.id,
        investigationId: investigation.id,
        status: investigation.status,
      });
      return {
        investigation,
        timeline,
        deduplicated: true,
        resumed: false,
      };
    }

    if (incident.status === IncidentStatus.OPEN) {
      await this.incidentStore.updateStatus(
        incident.id,
        IncidentStatus.INVESTIGATING,
        `Investigation ${investigation.id} started (${triggerSource})`,
      );
    }

    return this.executeWorkflow({
      incident,
      investigation,
      timeline,
      resumed: false,
      userId: params.userId,
      userQuestion: params.userQuestion,
    });
  }

  /**
   * Resumes an interrupted or partially degraded investigation from its last persisted state,
   * skipping stages already completed as SUCCEEDED.
   */
  async resumeInvestigation(
    investigationId: string,
    options: { userId?: string; userQuestion?: string } = {},
  ): Promise<OrchestratedInvestigationResult> {
    const investigation = await this.investigationStore.findById(investigationId);
    if (!investigation) {
      throw AppError.notFound(`Investigation ${investigationId} not found`);
    }

    setIncidentContext(investigation.incidentId);
    setInvestigationContext(investigation.id);

    const incident = await this.incidentStore.findById(investigation.incidentId);
    if (!incident) {
      throw AppError.notFound(`Incident ${investigation.incidentId} not found`);
    }

    const timeline = await this.investigationStore.getTimeline(investigation.id);

    if (
      investigation.status === InvestigationStatus.COMPLETED ||
      investigation.status === InvestigationStatus.CANCELLED
    ) {
      return {
        investigation,
        timeline,
        deduplicated: false,
        resumed: false,
      };
    }

    logger.info('Resuming interrupted investigation from persisted state', {
      incidentId: incident.id,
      investigationId: investigation.id,
      currentStatus: investigation.status,
    });

    await this.investigationStore.updateInvestigationState(investigation.id, {
      status: InvestigationStatus.RUNNING,
    });

    return this.executeWorkflow({
      incident,
      investigation: { ...investigation, status: InvestigationStatus.RUNNING },
      timeline,
      resumed: true,
      userId: options.userId,
      userQuestion: options.userQuestion,
    });
  }

  private async executeWorkflow(params: {
    incident: Incident;
    investigation: Investigation;
    timeline: InvestigationStep[];
    resumed: boolean;
    userId?: string;
    userQuestion?: string;
  }): Promise<OrchestratedInvestigationResult> {
    const workflowStart = Date.now();
    const { incident, investigation, timeline } = params;
    setIncidentContext(incident.id);
    setInvestigationContext(investigation.id);

    return diagnosticsTracker.trackAgentExecution(
      {
        agentName: 'orchestrator',
        operation: params.resumed ? 'resume_workflow' : 'execute_workflow',
        inputReference: `incident:${incident.id} (${incident.serviceName})`,
        incidentId: incident.id,
        investigationId: investigation.id,
        classifyResult: (result) =>
          result.investigation.degradedStages.length > 0
            ? {
                outputStatus: 'DEGRADED',
                errorCode: 'PARTIAL_STAGE_FAILURE',
                errorMessage:
                  result.investigation.failureMessages.join(' | ') ||
                  `Degraded stages: ${result.investigation.degradedStages.join(', ')}`,
              }
            : { outputStatus: 'SUCCEEDED' },
      },
      async () => {
        const stepMap = new Map(timeline.map((s) => [s.stepType, s]));

    const degradedStages = new Set<string>(investigation.degradedStages);
    const failureMessages = new Set<string>(investigation.failureMessages);

    // 1. Diagnostic Agent (Prometheus + Loki)
    let diagnosticResult = investigation.diagnosticResult;
    const diagStep = stepMap.get(InvestigationStepType.DIAGNOSTIC);
    if (diagStep?.status === InvestigationStepStatus.SUCCEEDED && diagnosticResult) {
      logger.info('Skipping already succeeded DIAGNOSTIC stage on resume', {
        investigationId: investigation.id,
      });
    } else {
      const stageOutcome = await this.runTrackedStage(
        investigation.id,
        InvestigationStepType.DIAGNOSTIC,
        () => this.diagnostic.diagnoseFromIncidentRecord(incident, investigation.id),
        (res) => {
          const failedMetrics = res.metricsRetrieved.filter((m) => m.status === 'failed');
          const lokiMissing = res.missingInformation.find((m) => m.source === 'loki');
          const promUnavailable = failedMetrics.length === res.metricsRetrieved.length && res.metricsRetrieved.length > 0;
          const issues: string[] = [];

          if (failedMetrics.length > 0) {
            issues.push(
              `Prometheus metrics unavailable (${failedMetrics.length}/${res.metricsRetrieved.length} failed): ${failedMetrics
                .map((m) => `${m.metricName}: ${m.errorMessage ?? 'failed'}`)
                .slice(0, 3)
                .join('; ')}`,
            );
          }
          if (lokiMissing) {
            issues.push(`Loki logs unavailable: ${lokiMissing.reason}`);
          }

          if (promUnavailable && lokiMissing) {
            return {
              status: InvestigationStepStatus.FAILED,
              summary: 'Both Prometheus metrics and Loki logs failed to load.',
              errorMessage: issues.join(' | '),
            };
          }
          if (issues.length > 0) {
            return {
              status: InvestigationStepStatus.DEGRADED,
              summary: `Diagnostics completed with partial telemetry gaps: ${issues.join(' | ')}`,
              errorMessage: issues.join(' | '),
            };
          }
          return {
            status: InvestigationStepStatus.SUCCEEDED,
            summary: res.diagnosticSummary,
            errorMessage: null,
          };
        },
      );

      if (stageOutcome.value) {
        diagnosticResult = stageOutcome.value;
      } else {
        diagnosticResult = buildUnavailableDiagnosticFallback(
          incident,
          investigation.id,
          stageOutcome.errorMessage ?? 'Diagnostic stage crashed',
        );
      }

      if (
        stageOutcome.status === InvestigationStepStatus.DEGRADED ||
        stageOutcome.status === InvestigationStepStatus.FAILED
      ) {
        degradedStages.add(InvestigationStepType.DIAGNOSTIC);
        if (stageOutcome.errorMessage) failureMessages.add(stageOutcome.errorMessage);
      }

      await this.investigationStore.updateInvestigationState(investigation.id, {
        diagnosticResult,
        degradedStages: Array.from(degradedStages),
        failureMessages: Array.from(failureMessages),
      });
    }

    // 2. Memory Retrieval Agent (Hindsight)
    let memoryResult = investigation.memoryRetrievalResult;
    const memStep = stepMap.get(InvestigationStepType.MEMORY_RECALL);
    if (memStep?.status === InvestigationStepStatus.SUCCEEDED && memoryResult) {
      logger.info('Skipping already succeeded MEMORY_RECALL stage on resume', {
        investigationId: investigation.id,
      });
    } else {
      const stageOutcome = await this.runTrackedStage(
        investigation.id,
        InvestigationStepType.MEMORY_RECALL,
        () =>
          this.memoryRetrieval.retrieveRelevantMemories({
            tenantId: investigation.tenantId,
            userId: params.userId,
            investigationId: investigation.id,
            incident,
            diagnosticResult: diagnosticResult!,
            userQuestion: params.userQuestion,
          }),
        (res) => {
          if (res.degraded) {
            return {
              status: InvestigationStepStatus.DEGRADED,
              summary: res.retrievalSummary,
              errorMessage: `Hindsight unavailable: ${res.degradedReason ?? 'memory engine degraded'}`,
            };
          }
          return {
            status: InvestigationStepStatus.SUCCEEDED,
            summary: res.retrievalSummary,
            errorMessage: null,
          };
        },
      );

      if (stageOutcome.value) {
        memoryResult = stageOutcome.value;
      } else {
        memoryResult = buildUnavailableMemoryFallback(
          incident,
          investigation.id,
          stageOutcome.errorMessage ?? 'Memory retrieval crashed',
        );
      }

      if (
        stageOutcome.status === InvestigationStepStatus.DEGRADED ||
        stageOutcome.status === InvestigationStepStatus.FAILED
      ) {
        degradedStages.add(InvestigationStepType.MEMORY_RECALL);
        if (stageOutcome.errorMessage) failureMessages.add(stageOutcome.errorMessage);
      }

      await this.investigationStore.updateInvestigationState(investigation.id, {
        memoryRetrievalResult: memoryResult,
        memoryReferences: memoryResult.historicalIncidentIds,
        degradedStages: Array.from(degradedStages),
        failureMessages: Array.from(failureMessages),
      });
    }

    // 3. Root Cause Analysis Agent (Groq)
    let rcaResult = investigation.rcaResult;
    const rcaStep = stepMap.get(InvestigationStepType.ROOT_CAUSE_ANALYSIS);
    if (rcaStep?.status === InvestigationStepStatus.SUCCEEDED && rcaResult) {
      logger.info('Skipping already succeeded ROOT_CAUSE_ANALYSIS stage on resume', {
        investigationId: investigation.id,
      });
    } else {
      const stageOutcome = await this.runTrackedStage(
        investigation.id,
        InvestigationStepType.ROOT_CAUSE_ANALYSIS,
        () =>
          this.rca.analyze({
            investigationId: investigation.id,
            incident,
            diagnosticResult: diagnosticResult!,
            memoryRetrievalResult: memoryResult!,
          }),
        (res) => {
          if (res.degraded) {
            return {
              status: InvestigationStepStatus.DEGRADED,
              summary: res.analysisSummary,
              errorMessage: `Groq RCA unavailable: ${res.degradedReason ?? 'LLM analysis failed'}`,
            };
          }
          return {
            status: InvestigationStepStatus.SUCCEEDED,
            summary: res.analysisSummary,
            errorMessage: null,
          };
        },
      );

      if (stageOutcome.value) {
        rcaResult = stageOutcome.value;
      } else {
        const msg = stageOutcome.errorMessage ?? 'Root Cause Analysis crashed';
        rcaResult = {
          incidentId: incident.id,
          investigationId: investigation.id,
          affectedService: incident.serviceName,
          rankedHypotheses: [],
          overallConfidence: {
            score: 0,
            level: 'LOW',
            rationale: `Analysis failed: ${msg}`,
            limitingFactors: [msg],
          },
          supportingEvidence: [],
          contradictingEvidence: [],
          missingEvidence: [],
          historicalMemoryReferences: [],
          uncertaintyAndLimitations: [msg],
          analysisSummary: `Root cause analysis failed without fabricating a diagnosis: ${msg}`,
          llmModel: 'unavailable',
          degraded: true,
          degradedReason: msg,
          generatedAt: new Date().toISOString(),
        };
      }

      if (
        stageOutcome.status === InvestigationStepStatus.DEGRADED ||
        stageOutcome.status === InvestigationStepStatus.FAILED
      ) {
        degradedStages.add(InvestigationStepType.ROOT_CAUSE_ANALYSIS);
        if (stageOutcome.errorMessage) failureMessages.add(stageOutcome.errorMessage);
      }

      await this.investigationStore.updateInvestigationState(investigation.id, {
        rcaResult,
        hypothesis: rcaResult.rankedHypotheses[0]?.title ?? null,
        rootCauseSummary: rcaResult.analysisSummary,
        confidenceScore: rcaResult.overallConfidence.score,
        degradedStages: Array.from(degradedStages),
        failureMessages: Array.from(failureMessages),
      });
    }

    // 4. Resolution Agent (Groq + Safety Guardrails)
    let resolutionPlan = investigation.resolutionPlan;
    const resStep = stepMap.get(InvestigationStepType.RESOLUTION_PLANNING);
    if (resStep?.status === InvestigationStepStatus.SUCCEEDED && resolutionPlan) {
      logger.info('Skipping already succeeded RESOLUTION_PLANNING stage on resume', {
        investigationId: investigation.id,
      });
    } else {
      const stageOutcome = await this.runTrackedStage(
        investigation.id,
        InvestigationStepType.RESOLUTION_PLANNING,
        () =>
          this.resolution.generateResolutionPlan({
            investigationId: investigation.id,
            incident,
            diagnosticResult: diagnosticResult!,
            memoryRetrievalResult: memoryResult!,
            rcaResult: rcaResult!,
          }),
        (res) => {
          if (res.degraded) {
            return {
              status: InvestigationStepStatus.DEGRADED,
              summary: `Resolution planning degraded (${res.degradedReason ?? 'LLM failed'}); provided read-only checks.`,
              errorMessage: `Groq Resolution unavailable: ${res.degradedReason ?? 'LLM failed'}`,
            };
          }
          return {
            status: InvestigationStepStatus.SUCCEEDED,
            summary: `Generated ${res.recommendedActions.length} engineer-approved action proposal(s).`,
            errorMessage: null,
          };
        },
      );

      if (stageOutcome.value) {
        resolutionPlan = stageOutcome.value;
      } else {
        const msg = stageOutcome.errorMessage ?? 'Resolution planning crashed';
        resolutionPlan = {
          incidentId: incident.id,
          investigationId: investigation.id,
          affectedService: incident.serviceName,
          requiresEngineerApproval: true,
          autonomousExecutionAllowed: false,
          recommendedActions: [],
          verificationSteps: [],
          safetyNotices: [`Resolution planning failed: ${msg}`],
          uncertaintyAndLimitations: [msg],
          llmModel: 'unavailable',
          degraded: true,
          degradedReason: msg,
          generatedAt: new Date().toISOString(),
        };
      }

      if (
        stageOutcome.status === InvestigationStepStatus.DEGRADED ||
        stageOutcome.status === InvestigationStepStatus.FAILED
      ) {
        degradedStages.add(InvestigationStepType.RESOLUTION_PLANNING);
        if (stageOutcome.errorMessage) failureMessages.add(stageOutcome.errorMessage);
      }

      await this.investigationStore.updateInvestigationState(investigation.id, {
        resolutionPlan,
        recommendedActions: resolutionPlan.recommendedActions.map(
          (a) => `[${a.riskLevel}] ${a.title}: ${a.stepDescription}`,
        ),
        degradedStages: Array.from(degradedStages),
        failureMessages: Array.from(failureMessages),
      });
    }

    // Advance Incident & Investigation to AWAITING_ENGINEER_FEEDBACK
    const totalDurationMs = Date.now() - workflowStart;
    const finalInvestigation = await this.investigationStore.updateInvestigationState(
      investigation.id,
      {
        status: InvestigationStatus.AWAITING_ENGINEER_FEEDBACK,
        durationMs: totalDurationMs,
        degradedStages: Array.from(degradedStages),
        failureMessages: Array.from(failureMessages),
      },
    );

    const refreshedIncident = await this.incidentStore.findById(incident.id);
    if (refreshedIncident?.status === IncidentStatus.INVESTIGATING) {
      await this.incidentStore.updateStatus(
        incident.id,
        IncidentStatus.ANALYSIS_COMPLETED,
        `Investigation ${investigation.id} completed analysis`,
      );
      await this.incidentStore.updateStatus(
        incident.id,
        IncidentStatus.AWAITING_ENGINEER_FEEDBACK,
        'Waiting for verified engineer feedback before updating Hindsight memory',
      );
    } else if (refreshedIncident?.status === IncidentStatus.ANALYSIS_COMPLETED) {
      await this.incidentStore.updateStatus(
        incident.id,
        IncidentStatus.AWAITING_ENGINEER_FEEDBACK,
        'Waiting for verified engineer feedback before updating Hindsight memory',
      );
    }

    const updatedTimeline = await this.investigationStore.getTimeline(investigation.id);

    logger.info('Orchestrator finished investigation analysis; awaiting engineer feedback', {
      incidentId: incident.id,
      investigationId: investigation.id,
      durationMs: totalDurationMs,
      degradedStages: Array.from(degradedStages),
      resumed: params.resumed,
    });

    return {
      investigation: finalInvestigation,
      timeline: updatedTimeline,
      deduplicated: false,
      resumed: params.resumed,
    };
      },
    );
  }

  /**
   * Completes the final workflow stage (Learning Module) after an engineer submits
   * verified feedback, retaining the outcome in Hindsight and updating lifecycle states.
   */
  async submitFeedbackAndLearn(
    investigationId: string,
    feedback: SubmitFeedbackInput,
    callerScope: { callerTenantId?: string; callerUserId?: string } = {},
  ): Promise<{
    feedback: EngineeringFeedback;
    investigation: Investigation;
    timeline: InvestigationStep[];
  }> {
    const investigation = await this.investigationStore.findById(investigationId);
    if (!investigation) {
      throw AppError.notFound(`Investigation ${investigationId} not found`);
    }

    setIncidentContext(investigation.incidentId);
    setInvestigationContext(investigation.id);

    const incident = await this.incidentStore.findById(investigation.incidentId);
    if (!incident) {
      throw AppError.notFound(`Incident ${investigation.incidentId} not found`);
    }

    const startedAt = Date.now();
    await this.investigationStore.markStepInProgress(
      investigation.id,
      InvestigationStepType.LEARNING_RETENTION,
      1,
    );

    try {
      const { feedbackRecord, memoryResult } =
        await this.learning.learnFromVerifiedFeedback({
          tenantId: investigation.tenantId,
          callerTenantId: callerScope.callerTenantId ?? feedback.tenantId,
          callerUserId: callerScope.callerUserId,
          incident,
          investigationId: investigation.id,
          diagnosticResult: investigation.diagnosticResult,
          suspectedRootCause: investigation.hypothesis,
          feedback,
        });

      const durationMs = Date.now() - startedAt;
      const degradedStages = new Set(investigation.degradedStages);
      const failureMessages = new Set(investigation.failureMessages);

      if (memoryResult.degraded) {
        degradedStages.add(InvestigationStepType.LEARNING_RETENTION);
        if (memoryResult.degradedReason) {
          failureMessages.add(`Hindsight learning retention unavailable: ${memoryResult.degradedReason}`);
        }
      }

      const stepStatus = memoryResult.retained || memoryResult.deduplicated
        ? InvestigationStepStatus.SUCCEEDED
        : InvestigationStepStatus.DEGRADED;

      const stepSummary = memoryResult.deduplicated
        ? `Duplicate feedback already retained in Hindsight (${feedbackRecord.memoryStatus}).`
        : memoryResult.retained
          ? `Retained engineer-verified outcome (${feedback.verifiedSuccess ? 'VERIFIED_SUCCESS' : 'VERIFIED_UNSUCCESSFUL'}, decision=${feedbackRecord.rootCauseDecision}) in Hindsight.`
          : `Feedback saved to PostgreSQL, but Hindsight retention degraded: ${memoryResult.degradedReason ?? 'unavailable'}.`;

      await this.investigationStore.completeStep(
        investigation.id,
        InvestigationStepType.LEARNING_RETENTION,
        {
          status: stepStatus,
          summary: stepSummary,
          payload: {
            feedbackId: feedbackRecord.id,
            rootCauseDecision: feedbackRecord.rootCauseDecision,
            proposedRootCause: feedbackRecord.proposedRootCause,
            verifiedRootCause: feedbackRecord.verifiedRootCause,
            memoryStatus: feedbackRecord.memoryStatus,
            syncedToMemory: feedbackRecord.syncedToMemory,
            memoryDegraded: feedbackRecord.memoryDegraded,
            correctedAt: feedbackRecord.correctedAt,
            bankId: memoryResult.bankId,
          },
          errorMessage: memoryResult.degradedReason ?? null,
          durationMs,
          attemptCount: 1,
        },
      );

      // Preserve investigation.hypothesis untouched; update status only if resolution succeeded
      const updatedInvestigation = await this.investigationStore.updateInvestigationState(
        investigation.id,
        {
          status: feedback.verifiedSuccess
            ? InvestigationStatus.COMPLETED
            : InvestigationStatus.AWAITING_ENGINEER_FEEDBACK,
          completedAt: feedback.verifiedSuccess ? new Date().toISOString() : null,
          degradedStages: Array.from(degradedStages),
          failureMessages: Array.from(failureMessages),
        },
      );

      if (feedback.verifiedSuccess && incident.status !== IncidentStatus.RESOLVED) {
        await this.incidentStore.updateStatus(
          incident.id,
          IncidentStatus.RESOLVED,
          `Resolved and verified by ${feedback.submittedBy}`,
        );
      }

      const timeline = await this.investigationStore.getTimeline(investigation.id);
      return {
        feedback: feedbackRecord,
        investigation: updatedInvestigation,
        timeline,
      };
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      const errMessage = err instanceof Error ? err.message : String(err);
      await this.investigationStore.completeStep(
        investigation.id,
        InvestigationStepType.LEARNING_RETENTION,
        {
          status: InvestigationStepStatus.FAILED,
          summary: 'Learning retention failed',
          payload: {},
          errorMessage: errMessage,
          durationMs,
          attemptCount: 1,
        },
      );
      throw err;
    }
  }

  private async runTrackedStage<T extends object>(
    investigationId: string,
    stepType: InvestigationStepType,
    fn: () => Promise<T>,
    classifyOutcome: (result: T) => {
      status: InvestigationStepStatus;
      summary: string;
      errorMessage: string | null;
    },
  ): Promise<{
    value: T | null;
    status: InvestigationStepStatus;
    errorMessage: string | null;
  }> {
    const config = getEnvConfig();
    const startedAt = Date.now();
    let attemptCount = 0;

    try {
      const value = await withRetry(
        async (attempt) => {
          attemptCount = attempt;
          await this.investigationStore.markStepInProgress(
            investigationId,
            stepType,
            attempt,
          );
          return withTimeout(
            fn,
            config.ORCHESTRATOR_STAGE_TIMEOUT_MS,
            `orchestrator.${stepType}`,
          );
        },
        {
          maxAttempts: 2,
          baseDelayMs: 200,
          operationName: `orchestrator.${stepType}`,
        },
      );

      const durationMs = Date.now() - startedAt;
      const classified = classifyOutcome(value);

      await this.investigationStore.completeStep(investigationId, stepType, {
        status: classified.status,
        summary: classified.summary,
        payload: value as unknown as Record<string, unknown>,
        errorMessage: classified.errorMessage,
        durationMs,
        attemptCount,
      });

      logger.info('Orchestrator stage finished', {
        investigationId,
        stepType,
        status: classified.status,
        durationMs,
        attemptCount,
      });

      return {
        value,
        status: classified.status,
        errorMessage: classified.errorMessage,
      };
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      const errorMessage = err instanceof Error ? err.message : String(err);

      await this.investigationStore.completeStep(investigationId, stepType, {
        status: InvestigationStepStatus.FAILED,
        summary: `${stepType} stage failed`,
        payload: {},
        errorMessage,
        durationMs,
        attemptCount: Math.max(1, attemptCount),
      });

      logger.error('Orchestrator stage failed after retries', {
        investigationId,
        stepType,
        durationMs,
        attemptCount,
        error: err,
      });

      return {
        value: null,
        status: InvestigationStepStatus.FAILED,
        errorMessage,
      };
    }
  }
}

export const agentOrchestrator = new AgentOrchestrator();
