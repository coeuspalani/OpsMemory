export interface DiagnosticTimeWindow {
  start: string;
  end: string;
  baselineStart: string;
  baselineEnd: string;
  stepSeconds: number;
}

export interface MetricSnapshot {
  metricName: string;
  query: string;
  unit: string;
  currentValue: number | null;
  currentAverage: number | null;
  baselineAverage: number | null;
  deltaPercent: number | null;
  sampleCount: number;
  latestTimestamp: string | null;
  status: 'ok' | 'no_data' | 'failed';
  errorMessage?: string;
}

export interface DiagnosticLogEntry {
  timestamp: string;
  level: string;
  service: string;
  requestId?: string;
  message: string;
  downstreamService?: string;
  raw: string;
}

export interface RecurringErrorPattern {
  pattern: string;
  count: number;
  sampleMessage: string;
  firstSeen: string;
  lastSeen: string;
}

export interface DiagnosticAnomaly {
  code: string;
  severity: 'critical' | 'warning' | 'info';
  metricOrSource: string;
  observedValue: string;
  baselineOrThreshold: string;
  description: string;
  detectedAt: string;
}

export interface DiagnosticMissingInfo {
  source: 'prometheus' | 'loki';
  item: string;
  reason: string;
}

export interface DiagnosticResult {
  incidentId: string;
  investigationId: string;
  affectedService: string;
  timeWindow: DiagnosticTimeWindow;
  metricsRetrieved: MetricSnapshot[];
  relevantLogEntries: DiagnosticLogEntry[];
  recurringErrorPatterns: RecurringErrorPattern[];
  observedAnomalies: DiagnosticAnomaly[];
  evidenceTimestamps: string[];
  missingInformation: DiagnosticMissingInfo[];
  diagnosticSummary: string;
  generatedAt: string;
}
