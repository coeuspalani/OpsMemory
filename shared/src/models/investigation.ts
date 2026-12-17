import { DiagnosticResult } from './diagnostic';
import { MemoryRetrievalResult } from './memory-retrieval-agent';
import { ResolutionPlanResult, RootCauseAnalysisResult } from './analysis';

export enum InvestigationStatus {
  PENDING = 'PENDING',
  RUNNING = 'RUNNING',
  AWAITING_ENGINEER_FEEDBACK = 'AWAITING_ENGINEER_FEEDBACK',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
  CANCELLED = 'CANCELLED',
}

export enum InvestigationStepType {
  DIAGNOSTIC = 'DIAGNOSTIC',
  MEMORY_RECALL = 'MEMORY_RECALL',
  ROOT_CAUSE_ANALYSIS = 'ROOT_CAUSE_ANALYSIS',
  RESOLUTION_PLANNING = 'RESOLUTION_PLANNING',
  LEARNING_RETENTION = 'LEARNING_RETENTION',
}

export enum InvestigationStepStatus {
  PENDING = 'PENDING',
  IN_PROGRESS = 'IN_PROGRESS',
  SUCCEEDED = 'SUCCEEDED',
  DEGRADED = 'DEGRADED',
  FAILED = 'FAILED',
  SKIPPED = 'SKIPPED',
}

export interface InvestigationStep {
  id: string;
  investigationId: string;
  stepType: InvestigationStepType;
  status: InvestigationStepStatus;
  summary: string | null;
  payload: Record<string, unknown>;
  errorMessage: string | null;
  durationMs: number | null;
  attemptCount: number;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
}

export interface Investigation {
  id: string;
  incidentId: string;
  tenantId: string;
  status: InvestigationStatus;
  triggerSource: 'AUTO' | 'CHAT' | 'MANUAL';
  hypothesis: string | null;
  rootCauseSummary: string | null;
  confidenceScore: number | null;
  recommendedActions: string[];
  memoryReferences: string[];
  diagnosticResult: DiagnosticResult | null;
  memoryRetrievalResult: MemoryRetrievalResult | null;
  rcaResult: RootCauseAnalysisResult | null;
  resolutionPlan: ResolutionPlanResult | null;
  degradedStages: string[];
  failureMessages: string[];
  durationMs: number | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OrchestratedInvestigationResult {
  investigation: Investigation;
  timeline: InvestigationStep[];
  deduplicated: boolean;
  resumed: boolean;
}
