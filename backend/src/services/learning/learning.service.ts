import { createHash } from 'crypto';
import {
  DiagnosticResult,
  EngineeringFeedback,
  ErrorCode,
  FeedbackMemoryStatus,
  FeedbackVerdict,
  Incident,
  IncidentHistoryEventType,
  MemoryCategory,
  MemoryVerificationResult,
  RetainMemoryResult,
  RootCauseDecision,
  SubmitFeedbackInput,
} from '@opsmemory/shared';
import { incidentRepository } from '../../db/repositories/incident.repository';
import {
  InvestigationStore,
  investigationRepository,
} from '../../db/repositories/investigation.repository';
import { diagnosticsTracker } from '../../telemetry/diagnostics-tracker';
import { AppError } from '../../utils/app-error';
import { logger } from '../../utils/logger';
import { setIncidentContext, setInvestigationContext } from '../../utils/request-context';
import { OpsMemoryEngine, memoryService } from '../memory/memory.service';
import { buildTenantBankId } from '../memory/memory-validator';

const NON_HUMAN_VERIFIERS = new Set(['ai', 'llm', 'auto', 'automated', 'system', 'agent', 'bot']);

export interface IncidentHistoryWriterPort {
  appendHistoryEvent?(input: {
    incidentId: string;
    eventType: IncidentHistoryEventType;
    message: string;
    metadata?: Record<string, unknown>;
  }): Promise<void>;
}

function inferMemoryCategory(
  incident: Pick<Incident, 'alertName' | 'title'>,
  diagnostic?: DiagnosticResult | null,
): MemoryCategory {
  const codes = new Set(diagnostic?.observedAnomalies.map((a) => a.code) ?? []);
  const text = `${incident.alertName} ${incident.title}`.toLowerCase();

  if (codes.has('DB_CONNECTION_EXHAUSTION') || /db|database|postgres|pool/.test(text)) {
    return MemoryCategory.DATABASE;
  }
  if (codes.has('HIGH_CPU_UTILIZATION') || /cpu/.test(text)) {
    return MemoryCategory.CPU_SATURATION;
  }
  if (codes.has('HIGH_MEMORY_UTILIZATION') || /memory|oom/.test(text)) {
    return MemoryCategory.MEMORY_PRESSURE;
  }
  if (codes.has('ELEVATED_P95_LATENCY') || /latency|slow/.test(text)) {
    return MemoryCategory.LATENCY;
  }
  if (codes.has('HIGH_5XX_ERROR_RATE') || /5xx|error/.test(text)) {
    return MemoryCategory.ERROR_RATE;
  }
  if (codes.has('DOWNSTREAM_FAILURE_DETECTED') || /downstream|gateway/.test(text)) {
    return MemoryCategory.DOWNSTREAM_FAILURE;
  }
  if (codes.has('SERVICE_UNAVAILABLE') || /unavailable|down/.test(text)) {
    return MemoryCategory.AVAILABILITY;
  }
  return MemoryCategory.GENERAL;
}

function resolveRootCauseDecision(feedback: SubmitFeedbackInput): RootCauseDecision {
  if (feedback.rootCauseDecision) {
    return feedback.rootCauseDecision;
  }
  if (feedback.verdict === FeedbackVerdict.INACCURATE) {
    return RootCauseDecision.REJECTED;
  }
  if (feedback.verdict === FeedbackVerdict.PARTIALLY_ACCURATE) {
    return RootCauseDecision.CORRECTED;
  }
  return RootCauseDecision.CONFIRMED;
}

function computeFeedbackIdempotencyKey(params: {
  tenantId: string;
  incidentId: string;
  investigationId: string;
  rootCauseDecision: RootCauseDecision;
  verifiedSuccess: boolean;
  verifiedRootCause: string | null;
  resolutionNotes: string;
}): string {
  const canonical = JSON.stringify({
    tenantId: params.tenantId,
    incidentId: params.incidentId,
    investigationId: params.investigationId,
    rootCauseDecision: params.rootCauseDecision,
    verifiedSuccess: params.verifiedSuccess,
    verifiedRootCause: params.verifiedRootCause?.trim() ?? null,
    resolutionNotes: params.resolutionNotes.trim(),
  });
  return createHash('sha256').update(canonical).digest('hex').slice(0, 32);
}

export class LearningService {
  constructor(
    private readonly memory: OpsMemoryEngine = memoryService,
    private readonly store: InvestigationStore = investigationRepository,
    private readonly incidentHistory: IncidentHistoryWriterPort = incidentRepository,
  ) {}

  async learnFromVerifiedFeedback(params: {
    tenantId: string;
    callerTenantId?: string;
    callerUserId?: string;
    incident: Incident;
    investigationId: string;
    diagnosticResult: DiagnosticResult | null;
    suspectedRootCause: string | null;
    feedback: SubmitFeedbackInput;
  }): Promise<{
    feedbackRecord: EngineeringFeedback;
    memoryResult: RetainMemoryResult;
  }> {
    const { incident, investigationId, diagnosticResult, feedback } = params;
    setIncidentContext(incident.id);
    setInvestigationContext(investigationId);

    return diagnosticsTracker.trackAgentExecution(
      {
        agentName: 'learning_module',
        operation: 'learn_from_verified_feedback',
        inputReference: `incident:${incident.id} / feedback:${feedback.verdict}`,
        incidentId: incident.id,
        investigationId,
        classifyResult: (result) =>
          result.memoryResult.degraded
            ? {
                outputStatus: 'DEGRADED',
                errorCode: 'HINDSIGHT_RETAIN_DEGRADED',
                errorMessage:
                  result.memoryResult.degradedReason ?? 'Hindsight retain degraded during learning',
              }
            : { outputStatus: 'SUCCEEDED' },
      },
      async () => {

    // 1. Validate tenant/team & user ownership
    if (params.callerTenantId && params.callerTenantId !== params.tenantId) {
      throw new AppError({
        code: ErrorCode.FORBIDDEN,
        statusCode: 403,
        message: `Tenant "${params.callerTenantId}" is not authorized to submit feedback for investigation owned by "${params.tenantId}"`,
      });
    }

    const submittedBy = feedback.submittedBy.trim();
    if (!submittedBy || NON_HUMAN_VERIFIERS.has(submittedBy.toLowerCase())) {
      throw AppError.validation(
        'Feedback must be submitted by a verified human engineer, not an automated agent',
      );
    }

    if (params.callerUserId && params.callerUserId !== submittedBy) {
      logger.warn('Feedback submittedBy differs from authenticated header user', {
        callerUserId: params.callerUserId,
        submittedBy,
        investigationId,
      });
      throw new AppError({
        code: ErrorCode.FORBIDDEN,
        statusCode: 403,
        message: `Authenticated user "${params.callerUserId}" does not match feedback owner "${submittedBy}"`,
      });
    }

    // 2. Validate root-cause decision & correction rules
    const rootCauseDecision = resolveRootCauseDecision(feedback);
    const actualRootCause = feedback.verifiedRootCause?.trim() || null;

    if (
      (rootCauseDecision === RootCauseDecision.REJECTED ||
        rootCauseDecision === RootCauseDecision.CORRECTED) &&
      !actualRootCause
    ) {
      throw AppError.validation(
        'Actual root cause (verifiedRootCause) is required when rejecting or correcting the proposed AI hypothesis',
      );
    }

    const effectiveConfirmedCause =
      actualRootCause ?? params.suspectedRootCause ?? incident.title;
    const isCorrection =
      rootCauseDecision === RootCauseDecision.REJECTED ||
      rootCauseDecision === RootCauseDecision.CORRECTED ||
      (actualRootCause !== null &&
        params.suspectedRootCause !== null &&
        actualRootCause.toLowerCase() !== params.suspectedRootCause.toLowerCase());

    const correctedAt = isCorrection ? new Date().toISOString() : null;
    const additionalObservations = feedback.additionalObservations ?? [];

    // 3. Build distilled incident experience (preserving AI proposal vs engineer correction)
    const observedSymptoms = Array.from(
      new Set([
        incident.alertName,
        incident.title,
        ...(diagnosticResult?.observedAnomalies.map(
          (a) => `${a.code}: ${a.observedValue}`,
        ) ?? []),
      ]),
    ).slice(0, 10);

    const diagnosticEvidence: string[] = (diagnosticResult?.metricsRetrieved ?? [])
      .filter((m) => m.status === 'ok' && m.currentValue !== null)
      .slice(0, 4)
      .map((m) => `${m.metricName}=${m.currentValue}${m.unit}`);

    if (diagnosticResult?.recurringErrorPatterns[0]) {
      diagnosticEvidence.push(
        `Recurring log (${diagnosticResult.recurringErrorPatterns[0].count}x): ${diagnosticResult.recurringErrorPatterns[0].sampleMessage.slice(0, 200)}`,
      );
    }

    if (isCorrection && params.suspectedRootCause) {
      diagnosticEvidence.push(
        `Rejected AI hypothesis (${correctedAt}): ${params.suspectedRootCause.slice(0, 200)}`,
      );
    }

    for (const obs of additionalObservations.slice(0, 3)) {
      diagnosticEvidence.push(`Engineer observation: ${obs.slice(0, 220)}`);
    }

    const troubleshootingSteps = Array.from(
      new Set([...(feedback.troubleshootingSteps ?? []), ...additionalObservations]),
    ).slice(0, 20);

    const category = inferMemoryCategory(incident, diagnosticResult);
    const resolutionText = feedback.verifiedSuccess
      ? feedback.resolutionNotes
      : feedback.attemptedResolution?.trim() || feedback.resolutionNotes;

    // 4. Prevent duplicate Hindsight memory retention using idempotency key
    const idempotencyKey = computeFeedbackIdempotencyKey({
      tenantId: params.tenantId,
      incidentId: incident.id,
      investigationId,
      rootCauseDecision,
      verifiedSuccess: feedback.verifiedSuccess,
      verifiedRootCause: effectiveConfirmedCause,
      resolutionNotes: feedback.resolutionNotes,
    });

    const existingDuplicate = this.store.findFeedbackByIdempotencyKey
      ? await this.store.findFeedbackByIdempotencyKey(params.tenantId, idempotencyKey)
      : null;

    let memoryResult: RetainMemoryResult;
    let memoryStatus: FeedbackMemoryStatus;

    if (existingDuplicate) {
      const bankId = buildTenantBankId(params.tenantId);
      memoryResult = {
        retained: false,
        bankId,
        degraded: false,
        deduplicated: true,
        skippedReason: `Duplicate feedback already retained in Hindsight (feedback ${existingDuplicate.id})`,
        redactedFieldsCount: 0,
      };
      memoryStatus = 'DUPLICATE_SKIPPED';
    } else {
      memoryResult = await this.memory.retainExperience({
        tenantId: params.tenantId,
        userId: submittedBy,
        incidentId: incident.id,
        affectedService: incident.serviceName,
        incidentCategory: category,
        observedSymptoms,
        diagnosticEvidence: diagnosticEvidence.slice(0, 8),
        suspectedRootCause: params.suspectedRootCause,
        confirmedRootCause: effectiveConfirmedCause,
        troubleshootingSteps,
        resolution: resolutionText,
        verificationResult: feedback.verifiedSuccess
          ? MemoryVerificationResult.VERIFIED_SUCCESS
          : MemoryVerificationResult.VERIFIED_UNSUCCESSFUL,
        verifiedBy: submittedBy,
        timestamp: correctedAt ?? incident.startedAt,
      });

      memoryStatus = memoryResult.retained
        ? 'RETAINED'
        : memoryResult.degraded
          ? 'DEGRADED'
          : 'PENDING';
    }

    // 5. Persist engineer feedback with full provenance & correction metadata
    const feedbackRecord = await this.store.saveEngineeringFeedback({
      tenantId: params.tenantId,
      incidentId: incident.id,
      investigationId,
      verdict: feedback.verdict,
      rootCauseDecision,
      proposedRootCause: params.suspectedRootCause,
      verifiedSuccess: feedback.verifiedSuccess,
      verifiedRootCause: effectiveConfirmedCause,
      attemptedResolution: feedback.attemptedResolution ?? null,
      resolutionNotes: feedback.resolutionNotes,
      additionalObservations,
      submittedBy,
      syncedToMemory: memoryResult.retained || Boolean(existingDuplicate),
      memoryDegraded: memoryResult.degraded,
      memoryStatus,
      memoryIdempotencyKey: idempotencyKey,
      correctedAt,
    });

    // 6. Append non-destructive audit event to incident_history
    if (this.incidentHistory.appendHistoryEvent) {
      await this.incidentHistory.appendHistoryEvent({
        incidentId: incident.id,
        eventType: isCorrection
          ? IncidentHistoryEventType.ROOT_CAUSE_CORRECTED
          : IncidentHistoryEventType.FEEDBACK_RECORDED,
        message: isCorrection
          ? `Engineer ${submittedBy} ${rootCauseDecision.toLowerCase()} AI hypothesis "${params.suspectedRootCause ?? 'none'}" -> actual root cause "${effectiveConfirmedCause}"`
          : `Engineer ${submittedBy} confirmed root cause "${effectiveConfirmedCause}" (resolution ${feedback.verifiedSuccess ? 'successful' : 'unsuccessful'})`,
        metadata: {
          investigationId,
          feedbackId: feedbackRecord.id,
          rootCauseDecision,
          proposedRootCause: params.suspectedRootCause,
          verifiedRootCause: effectiveConfirmedCause,
          verifiedSuccess: feedback.verifiedSuccess,
          correctedAt,
          memoryStatus,
          submittedBy,
        },
      });
    }

    logger.info('Learning Module processed verified engineering feedback', {
      tenantId: params.tenantId,
      incidentId: incident.id,
      investigationId,
      feedbackId: feedbackRecord.id,
      rootCauseDecision,
      isCorrection,
      verifiedSuccess: feedback.verifiedSuccess,
      memoryStatus,
      syncedToMemory: feedbackRecord.syncedToMemory,
      memoryDegraded: feedbackRecord.memoryDegraded,
    });

    return { feedbackRecord, memoryResult };
      },
    );
  }
}

export const learningService = new LearningService();
