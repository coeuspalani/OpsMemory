export type ConfidenceLevel = 'HIGH' | 'MEDIUM' | 'LOW';

export interface ConfidenceAssessment {
  score: number;
  level: ConfidenceLevel;
  rationale: string;
  limitingFactors: string[];
}

export interface RootCauseHypothesis {
  rank: number;
  title: string;
  explanation: string;
  confidence: ConfidenceAssessment;
  supportingEvidence: string[];
  contradictingEvidence: string[];
  missingEvidence: string[];
  relatedHistoricalIncidentIds: string[];
  historicalRelevanceAssessment: string;
}

export interface HistoricalMemoryReference {
  memoryId: string;
  historicalIncidentId: string | null;
  verificationStatus: string;
  isRelevant: boolean;
  relevanceReasoning: string;
}

export interface RootCauseAnalysisResult {
  incidentId: string;
  investigationId: string;
  affectedService: string;
  rankedHypotheses: RootCauseHypothesis[];
  overallConfidence: ConfidenceAssessment;
  supportingEvidence: string[];
  contradictingEvidence: string[];
  missingEvidence: string[];
  historicalMemoryReferences: HistoricalMemoryReference[];
  uncertaintyAndLimitations: string[];
  analysisSummary: string;
  llmModel: string;
  degraded: boolean;
  degradedReason?: string;
  generatedAt: string;
}

export type ActionRiskLevel = 'LOW' | 'MEDIUM' | 'HIGH';

export interface RecommendedAction {
  order: number;
  hypothesisRank: number;
  title: string;
  actionType: 'DIAGNOSTIC' | 'MITIGATION' | 'REMEDIATION';
  stepDescription: string;
  whyRecommended: string;
  riskLevel: ActionRiskLevel;
  risks: string[];
  reversible: boolean;
  rollbackPlan: string;
  expectedOutcome: string;
  verificationChecks: string[];
  requiresEngineerApproval: true;
  verificationStatus: 'UNVERIFIED_RECOMMENDATION';
}

export interface ResolutionPlanResult {
  incidentId: string;
  investigationId: string;
  affectedService: string;
  requiresEngineerApproval: true;
  autonomousExecutionAllowed: false;
  recommendedActions: RecommendedAction[];
  verificationSteps: string[];
  safetyNotices: string[];
  uncertaintyAndLimitations: string[];
  llmModel: string;
  degraded: boolean;
  degradedReason?: string;
  generatedAt: string;
}
