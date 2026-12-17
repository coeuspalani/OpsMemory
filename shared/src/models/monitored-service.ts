export type ServiceProbeMode =
  | 'AUTO'
  | 'PROMETHEUS_AND_HTTP'
  | 'HTTP_HEALTH_ONLY'
  | 'PROMETHEUS_ONLY';

export type ServiceProbeStatus = 'UNKNOWN' | 'HEALTHY' | 'DEGRADED' | 'UNREACHABLE';

export interface ServiceAlertThresholds {
  errorRate5xxPercent: number;
  p95LatencyMs: number;
  cpuPercent: number;
  dbPoolPercent: number;
  consecutiveFailures: number;
  checkIntervalSeconds: number;
  autoInvestigate: boolean;
}

export const DEFAULT_SERVICE_ALERT_THRESHOLDS: ServiceAlertThresholds = {
  errorRate5xxPercent: 5,
  p95LatencyMs: 1000,
  cpuPercent: 75,
  dbPoolPercent: 85,
  consecutiveFailures: 2,
  checkIntervalSeconds: 30,
  autoInvestigate: true,
};

export interface MonitoredService {
  id: string;
  tenantId: string;
  serviceName: string;
  displayName: string;
  environment: string;
  baseUrl: string;
  healthPath: string;
  metricsPath: string;
  scrapeTarget: string;
  scheme: 'http' | 'https';
  probeMode: ServiceProbeMode;
  lokiSelector: string;
  thresholds: ServiceAlertThresholds;
  enabled: boolean;
  autoAlertEnabled: boolean;
  isBuiltIn: boolean;
  lastProbeStatus: ServiceProbeStatus;
  lastHttpStatus: number | null;
  lastLatencyMs: number | null;
  lastError: string | null;
  lastCheckedAt: string | null;
  consecutiveFailures: number;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateMonitoredServiceRequest {
  serviceName: string;
  displayName?: string;
  environment?: string;
  baseUrl: string;
  healthPath?: string;
  metricsPath?: string;
  scrapeTarget?: string;
  probeMode?: ServiceProbeMode;
  lokiSelector?: string;
  thresholds?: Partial<ServiceAlertThresholds>;
  enabled?: boolean;
  autoAlertEnabled?: boolean;
  notes?: string;
}

export interface UpdateMonitoredServiceRequest {
  displayName?: string;
  environment?: string;
  baseUrl?: string;
  healthPath?: string;
  metricsPath?: string;
  scrapeTarget?: string;
  probeMode?: ServiceProbeMode;
  lokiSelector?: string;
  thresholds?: Partial<ServiceAlertThresholds>;
  enabled?: boolean;
  autoAlertEnabled?: boolean;
  notes?: string | null;
}

export interface ServiceConnectionTestRequest {
  serviceName?: string;
  baseUrl: string;
  healthPath?: string;
  metricsPath?: string;
  timeoutMs?: number;
}

export interface ServiceConnectionTestResult {
  testedAt: string;
  resolvedBaseUrl: string;
  healthUrl: string;
  metricsUrl: string;
  reachableHealth: boolean;
  healthStatusCode: number | null;
  healthLatencyMs: number | null;
  healthBodyPreview: string | null;
  healthError: string | null;
  reachableMetrics: boolean;
  metricsStatusCode: number | null;
  detectedMetricFamilies: string[];
  supportsOpsMemoryStandardMetrics: boolean;
  metricsError: string | null;
  recommendedProbeMode: ServiceProbeMode;
  suggestedScrapeTarget: string;
  networkingHints: string[];
}

export interface ServiceOnboardingSnippets {
  serviceName: string;
  prometheusFileSdJson: string;
  dockerComposeLabelsYaml: string;
  expressInstrumentationTs: string;
  pythonFastApiInstrumentationPy: string;
  curlTestWebhookCommand: string;
}

export interface ServiceListResponse {
  services: MonitoredService[];
  total: number;
  prometheusTargetsPath: string;
  prometheusLastSyncedAt: string | null;
  prometheusReloaded: boolean | null;
}
