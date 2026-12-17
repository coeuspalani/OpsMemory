export enum FeedbackVerdict {
  VERIFIED_ACCURATE = 'VERIFIED_ACCURATE',
  PARTIALLY_ACCURATE = 'PARTIALLY_ACCURATE',
  INACCURATE = 'INACCURATE',
}

export enum RootCauseDecision {
  CONFIRMED = 'CONFIRMED',
  REJECTED = 'REJECTED',
  CORRECTED = 'CORRECTED',
}

export type FeedbackMemoryStatus =
  | 'PENDING'
  | 'RETAINED'
  | 'DUPLICATE_SKIPPED'
  | 'DEGRADED';

export interface EngineeringFeedback {
  id: string;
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
  memoryIdempotencyKey: string | null;
  correctedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SubmitFeedbackInput {
  tenantId?: string;
  verdict: FeedbackVerdict;
  rootCauseDecision?: RootCauseDecision;
  verifiedSuccess: boolean;
  verifiedRootCause?: string | null;
  attemptedResolution?: string | null;
  resolutionNotes: string;
  troubleshootingSteps?: string[];
  additionalObservations?: string[];
  submittedBy: string;
}
