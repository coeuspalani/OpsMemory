export enum MemoryVerificationResult {
  UNVERIFIED_HYPOTHESIS = 'UNVERIFIED_HYPOTHESIS',
  VERIFIED_SUCCESS = 'VERIFIED_SUCCESS',
  VERIFIED_UNSUCCESSFUL = 'VERIFIED_UNSUCCESSFUL',
}

export enum MemoryCategory {
  DATABASE = 'DATABASE',
  CPU_SATURATION = 'CPU_SATURATION',
  MEMORY_PRESSURE = 'MEMORY_PRESSURE',
  LATENCY = 'LATENCY',
  ERROR_RATE = 'ERROR_RATE',
  DOWNSTREAM_FAILURE = 'DOWNSTREAM_FAILURE',
  DEPLOYMENT = 'DEPLOYMENT',
  AVAILABILITY = 'AVAILABILITY',
  GENERAL = 'GENERAL',
}

export interface IncidentMemoryExperience {
  tenantId: string;
  userId?: string;
  incidentId: string;
  affectedService: string;
  incidentCategory: MemoryCategory;
  observedSymptoms: string[];
  diagnosticEvidence: string[];
  suspectedRootCause: string | null;
  confirmedRootCause: string | null;
  troubleshootingSteps: string[];
  resolution: string | null;
  verificationResult: MemoryVerificationResult;
  verifiedBy?: string | null;
  timestamp: string;
}

export interface RetainMemoryResult {
  retained: boolean;
  bankId: string;
  degraded: boolean;
  degradedReason?: string;
  deduplicated?: boolean;
  skippedReason?: string;
  redactedFieldsCount: number;
}

export type MemorySearchBudget = 'low' | 'mid' | 'high';

export interface RecallMemoryQuery {
  tenantId: string;
  userId?: string;
  affectedService?: string;
  symptoms?: string[];
  errorDescriptions?: string[];
  diagnosticEvidence?: string[];
  userQuestion?: string;
  budget?: MemorySearchBudget;
  limit?: number;
  minScore?: number;
  includeUnsuccessful?: boolean;
  onlyVerifiedSuccesses?: boolean;
}

export interface RecalledMemoryItem {
  id: string;
  text: string;
  score: number;
  factType: string;
  incidentId?: string;
  affectedService?: string;
  incidentCategory?: string;
  verificationResult: MemoryVerificationResult;
  suspectedRootCause?: string | null;
  confirmedRootCause?: string | null;
  resolution?: string | null;
  occurredAt?: string;
  tags: string[];
  metadata: Record<string, string>;
}

export interface RecallMemoryResult {
  bankId: string;
  memories: RecalledMemoryItem[];
  verifiedSuccesses: RecalledMemoryItem[];
  unsuccessfulAttempts: RecalledMemoryItem[];
  unverifiedHypotheses: RecalledMemoryItem[];
  degraded: boolean;
  degradedReason?: string;
}

export interface ReflectMemoryQuery {
  tenantId: string;
  userId?: string;
  affectedService?: string;
  topic: string;
  budget?: MemorySearchBudget;
  includeFacts?: boolean;
}

export interface ReflectMemoryResult {
  bankId: string;
  synthesis: string;
  supportingMemories: RecalledMemoryItem[];
  degraded: boolean;
  degradedReason?: string;
}
