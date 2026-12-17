import { MemoryVerificationResult } from './memory';

export interface ConstructedMemoryQuery {
  affectedService: string;
  symptoms: string[];
  errorDescriptions: string[];
  diagnosticEvidence: string[];
  userQuestion?: string;
}

export interface HistoricalMemoryFinding {
  memoryId: string;
  historicalIncidentId: string | null;
  affectedService: string | null;
  incidentCategory: string | null;
  relevanceScore: number;
  verificationStatus: MemoryVerificationResult;
  suspectedRootCause: string | null;
  confirmedRootCause: string | null;
  historicalResolution: string | null;
  occurredAt: string | null;
  summaryText: string;
  differencesFromCurrentIncident: string[];
  cautionNotice: string | null;
}

export interface RecurringOperationalPattern {
  source: 'hindsight_reflect' | 'memory_cluster';
  pattern: string;
  occurrenceCount?: number;
  relatedIncidentIds: string[];
}

export interface MemoryRetrievalResult {
  incidentId: string;
  investigationId: string;
  affectedService: string;
  queryConstructed: ConstructedMemoryQuery;
  retrievedMemories: HistoricalMemoryFinding[];
  verifiedResolutions: HistoricalMemoryFinding[];
  unsuccessfulAttempts: HistoricalMemoryFinding[];
  unconfirmedHypotheses: HistoricalMemoryFinding[];
  recurringOperationalPatterns: RecurringOperationalPattern[];
  historicalIncidentIds: string[];
  confirmedRootCauses: string[];
  historicalResolutions: string[];
  importantDifferences: string[];
  reflectionSummary: string | null;
  hasRelevantMemories: boolean;
  degraded: boolean;
  degradedReason?: string;
  retrievalSummary: string;
  generatedAt: string;
}
