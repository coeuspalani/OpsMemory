import { randomUUID } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  EngineeringFeedback,
  ErrorCode,
  FeedbackMemoryStatus,
  FeedbackVerdict,
  Incident,
  IncidentHistoryEventType,
  IncidentSeverity,
  IncidentSource,
  IncidentStatus,
  MemoryVerificationResult,
  RootCauseDecision,
} from '@opsmemory/shared';
import { InvestigationStore } from '../../src/db/repositories/investigation.repository';
import {
  IncidentHistoryWriterPort,
  LearningService,
} from '../../src/services/learning/learning.service';
import { OpsMemoryEngine } from '../../src/services/memory/memory.service';

function createIncident(): Incident {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    incidentCode: 'INC-20261216-FB01',
    externalId: 'grafana:fb01',
    fingerprint: 'fb01',
    alertName: 'HighHttp5xxErrorRate',
    title: 'Payment Service 5xx surge',
    description: '5xx error rate exceeded 5%',
    severity: IncidentSeverity.SEV1,
    status: IncidentStatus.AWAITING_ENGINEER_FEEDBACK,
    source: IncidentSource.GRAFANA,
    serviceName: 'payment-service',
    environment: 'simulation',
    labels: { service: 'payment-service' },
    annotations: {},
    occurrenceCount: 1,
    startedAt: '2026-12-16T03:00:00.000Z',
    lastSeenAt: '2026-12-16T03:00:00.000Z',
    resolvedAt: null,
    createdAt: '2026-12-16T03:00:01.000Z',
    updatedAt: '2026-12-16T03:00:01.000Z',
  };
}

function createStoreStub() {
  const feedbacks: EngineeringFeedback[] = [];
  const store = {
    createOrGetActive: vi.fn(),
    findById: vi.fn(),
    listByIncidentId: vi.fn(),
    getTimeline: vi.fn(),
    markStepInProgress: vi.fn(),
    completeStep: vi.fn(),
    updateInvestigationState: vi.fn(),
    saveEngineeringFeedback: vi.fn(
      async (input: {
        tenantId: string;
        incidentId: string;
        investigationId: string;
        verdict: FeedbackVerdict;
        rootCauseDecision: RootCauseDecision;
        proposedRootCause: string | null;
        verifiedSuccess: boolean;
        verifiedRootCause: string | null;
        attemptedResolution: string | null;
        resolutionNotes: string;
        additionalObservations: string[];
        submittedBy: string;
        syncedToMemory: boolean;
        memoryDegraded: boolean;
        memoryStatus: FeedbackMemoryStatus;
        memoryIdempotencyKey: string;
        correctedAt: string | null;
      }) => {
        const now = new Date().toISOString();
        const record: EngineeringFeedback = {
          id: randomUUID(),
          ...input,
          createdAt: now,
          updatedAt: now,
        };
        feedbacks.push(record);
        return record;
      },
    ),
    findFeedbackByIdempotencyKey: vi.fn(async (tenantId: string, key: string) => {
      return (
        feedbacks.find(
          (f) =>
            f.tenantId === tenantId &&
            f.memoryIdempotencyKey === key &&
            f.syncedToMemory,
        ) ?? null
      );
    }),
  } as unknown as InvestigationStore;

  return { store, feedbacks };
}

describe('LearningService Unit Tests', () => {
  it('enforces tenant and user ownership and blocks non-human verifiers', async () => {
    const { store } = createStoreStub();
    const memory: OpsMemoryEngine = {
      retainExperience: vi.fn(),
      recallRelevantMemories: vi.fn(),
      reflectOnPatterns: vi.fn(),
    };

    const learning = new LearningService(memory, store, {});

    await expect(
      learning.learnFromVerifiedFeedback({
        tenantId: 'acme',
        callerTenantId: 'evil-tenant',
        incident: createIncident(),
        investigationId: 'inv-1',
        diagnosticResult: null,
        suspectedRootCause: 'AI guess',
        feedback: {
          verdict: FeedbackVerdict.VERIFIED_ACCURATE,
          verifiedSuccess: true,
          resolutionNotes: 'Fixed',
          submittedBy: 'alice@acme.io',
        },
      }),
    ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN, statusCode: 403 });

    await expect(
      learning.learnFromVerifiedFeedback({
        tenantId: 'acme',
        callerTenantId: 'acme',
        callerUserId: 'bob@acme.io',
        incident: createIncident(),
        investigationId: 'inv-1',
        diagnosticResult: null,
        suspectedRootCause: 'AI guess',
        feedback: {
          verdict: FeedbackVerdict.VERIFIED_ACCURATE,
          verifiedSuccess: true,
          resolutionNotes: 'Fixed',
          submittedBy: 'alice@acme.io',
        },
      }),
    ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN, statusCode: 403 });

    await expect(
      learning.learnFromVerifiedFeedback({
        tenantId: 'acme',
        incident: createIncident(),
        investigationId: 'inv-1',
        diagnosticResult: null,
        suspectedRootCause: 'AI guess',
        feedback: {
          verdict: FeedbackVerdict.VERIFIED_ACCURATE,
          verifiedSuccess: true,
          resolutionNotes: 'Auto verified',
          submittedBy: 'llm',
        },
      }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR, statusCode: 400 });
  });

  it('requires actual root cause when rejecting or correcting AI hypothesis', async () => {
    const { store } = createStoreStub();
    const memory: OpsMemoryEngine = {
      retainExperience: vi.fn(),
      recallRelevantMemories: vi.fn(),
      reflectOnPatterns: vi.fn(),
    };
    const learning = new LearningService(memory, store, {});

    await expect(
      learning.learnFromVerifiedFeedback({
        tenantId: 'acme',
        incident: createIncident(),
        investigationId: 'inv-1',
        diagnosticResult: null,
        suspectedRootCause: 'AI proposed CPU spin',
        feedback: {
          verdict: FeedbackVerdict.INACCURATE,
          rootCauseDecision: RootCauseDecision.REJECTED,
          verifiedSuccess: false,
          verifiedRootCause: null,
          resolutionNotes: 'AI hypothesis was wrong',
          submittedBy: 'alice@acme.io',
        },
      }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
  });

  it('prevents duplicate Hindsight memory retention for identical repeated feedback', async () => {
    const { store } = createStoreStub();
    const retainSpy = vi.fn().mockResolvedValue({
      retained: true,
      bankId: 'opsmemory-tenant-acme',
      degraded: false,
      redactedFieldsCount: 0,
    });
    const memory: OpsMemoryEngine = {
      retainExperience: retainSpy,
      recallRelevantMemories: vi.fn(),
      reflectOnPatterns: vi.fn(),
    };
    const historyEvents: Array<{ eventType: IncidentHistoryEventType; message: string }> = [];
    const historyWriter: IncidentHistoryWriterPort = {
      appendHistoryEvent: async (evt) => {
        historyEvents.push({ eventType: evt.eventType, message: evt.message });
      },
    };

    const learning = new LearningService(memory, store, historyWriter);

    const payload = {
      tenantId: 'acme',
      incident: createIncident(),
      investigationId: 'inv-1',
      diagnosticResult: null,
      suspectedRootCause: 'Connection pool leak',
      feedback: {
        verdict: FeedbackVerdict.VERIFIED_ACCURATE,
        rootCauseDecision: RootCauseDecision.CONFIRMED,
        verifiedSuccess: true,
        verifiedRootCause: 'Connection pool leak',
        resolutionNotes: 'Closed connections in transaction finally block',
        additionalObservations: ['Verified under 2x load test'],
        submittedBy: 'alice@acme.io',
      },
    };

    const first = await learning.learnFromVerifiedFeedback(payload);
    const second = await learning.learnFromVerifiedFeedback(payload);

    expect(retainSpy).toHaveBeenCalledTimes(1);
    expect(first.feedbackRecord.memoryStatus).toBe('RETAINED');
    expect(second.feedbackRecord.memoryStatus).toBe('DUPLICATE_SKIPPED');
    expect(second.memoryResult.deduplicated).toBe(true);
    expect(retainSpy.mock.calls[0]?.[0]).toMatchObject({
      verificationResult: MemoryVerificationResult.VERIFIED_SUCCESS,
    });
    expect(historyEvents[0]?.eventType).toBe(IncidentHistoryEventType.FEEDBACK_RECORDED);
  });
});
