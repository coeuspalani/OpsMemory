import {
  DiagnosticAnomaly,
  DiagnosticLogEntry,
  DiagnosticMissingInfo,
  DiagnosticResult,
  DiagnosticTimeWindow,
  Incident,
  MetricSnapshot,
  MonitoredService,
  RecurringErrorPattern,
} from '@opsmemory/shared';
import { monitoredServiceRepository } from '../db/repositories/monitored-service.repository';
import {
  LokiClient,
  lokiClient,
} from '../integrations/monitoring/loki.client';
import {
  PrometheusClient,
  PrometheusSamplePoint,
  prometheusClient,
} from '../integrations/monitoring/prometheus.client';
import { diagnosticsTracker } from '../telemetry/diagnostics-tracker';
import { logger } from '../utils/logger';
import { setIncidentContext, setInvestigationContext } from '../utils/request-context';

export interface DiagnosticInput {
  incidentId: string;
  investigationId: string;
  affectedService: string;
  detectedAt: string;
  incidentLabels?: Record<string, string>;
  lookbackMinutes?: number;
  baselineMinutes?: number;
  now?: Date;
}

interface MetricQuerySpec {
  metricName: string;
  unit: string;
  buildQuery: (service: string) => string;
  usePeakAsCurrent?: boolean;
}

const METRIC_SPECS: ReadonlyArray<MetricQuerySpec> = [
  {
    metricName: 'http_request_rate_rps',
    unit: 'req/s',
    buildQuery: (svc) => `sum(rate(http_requests_total{service="${svc}",route!="/metrics"}[1m]))`,
  },
  {
    metricName: 'http_failed_requests_rps',
    unit: 'req/s',
    buildQuery: (svc) => `sum(rate(http_errors_total{service="${svc}"}[1m]))`,
    usePeakAsCurrent: true,
  },
  {
    metricName: 'http_5xx_error_rate_percent',
    unit: '%',
    buildQuery: (svc) =>
      `100 * (sum(rate(http_errors_total{service="${svc}"}[1m])) / clamp_min(sum(rate(http_requests_total{service="${svc}",route!="/metrics"}[1m])), 0.001))`,
    usePeakAsCurrent: true,
  },
  {
    metricName: 'http_latency_p95_seconds',
    unit: 's',
    buildQuery: (svc) =>
      `histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket{service="${svc}",route!="/metrics"}[1m])))`,
    usePeakAsCurrent: true,
  },
  {
    metricName: 'cpu_utilization_percent',
    unit: '%',
    buildQuery: (svc) => `max(process_cpu_utilization_percent{service="${svc}"})`,
    usePeakAsCurrent: true,
  },
  {
    metricName: 'memory_utilization_percent',
    unit: '%',
    buildQuery: (svc) => `max(process_memory_utilization_percent{service="${svc}"})`,
    usePeakAsCurrent: true,
  },
  {
    metricName: 'db_connection_utilization_percent',
    unit: '%',
    buildQuery: (svc) => `100 * max(db_connection_utilization_ratio{service="${svc}"})`,
    usePeakAsCurrent: true,
  },
  {
    metricName: 'db_connections_active',
    unit: 'connections',
    buildQuery: (svc) => `max(db_connections_active{service="${svc}"})`,
    usePeakAsCurrent: true,
  },
  {
    metricName: 'db_connections_max',
    unit: 'connections',
    buildQuery: (svc) => `max(db_connections_max{service="${svc}"})`,
  },
  {
    metricName: 'service_availability',
    unit: 'ratio',
    buildQuery: (svc) => `min(service_availability{service="${svc}"})`,
  },
];

function sanitizeLabelValue(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.-]/g, '');
}

function roundTwo(value: number): number {
  return Math.round(value * 100) / 100;
}

function computeAverage(samples: PrometheusSamplePoint[]): number | null {
  if (samples.length === 0) return null;
  const sum = samples.reduce((acc, point) => acc + point.value, 0);
  return roundTwo(sum / samples.length);
}

function normalizeErrorPattern(message: string): string {
  return message
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<UUID>')
    .replace(/\b(ord|pay|usr|req|inv)-[a-z0-9]+\b/gi, '$1-<ID>')
    .replace(/\b\d+(\.\d+)?\b/g, '<N>')
    .trim();
}

function buildTimeWindow(input: DiagnosticInput): DiagnosticTimeWindow {
  const nowMs = (input.now ?? new Date()).getTime();
  const parsedDetected = Date.parse(input.detectedAt);
  const detectedMs = Number.isNaN(parsedDetected) ? nowMs : parsedDetected;

  const lookbackMs = (input.lookbackMinutes ?? 10) * 60_000;
  const baselineMs = (input.baselineMinutes ?? 25) * 60_000;

  const startMs = detectedMs - lookbackMs;
  const endMs = Math.min(nowMs, Math.max(detectedMs + 5 * 60_000, startMs + 60_000));
  const baselineEndMs = startMs - 60_000;
  const baselineStartMs = baselineEndMs - baselineMs;

  return {
    start: new Date(startMs).toISOString(),
    end: new Date(endMs).toISOString(),
    baselineStart: new Date(baselineStartMs).toISOString(),
    baselineEnd: new Date(baselineEndMs).toISOString(),
    stepSeconds: 15,
  };
}

export class DiagnosticAgent {
  constructor(
    private readonly prometheus: PrometheusClient = prometheusClient,
    private readonly loki: LokiClient = lokiClient,
  ) {}

  async diagnoseIncident(input: DiagnosticInput): Promise<DiagnosticResult> {
    setIncidentContext(input.incidentId);
    setInvestigationContext(input.investigationId);

    const affectedService = this.resolveAffectedService(input);

    return diagnosticsTracker.trackAgentExecution(
      {
        agentName: 'diagnostic_agent',
        operation: 'diagnose_incident',
        inputReference: `incident:${input.incidentId} (${affectedService})`,
        incidentId: input.incidentId,
        investigationId: input.investigationId,
        classifyResult: (result) => {
          const failedMetrics = result.metricsRetrieved.filter((m) => m.status === 'failed');
          const lokiMissing = result.missingInformation.find((m) => m.source === 'loki');
          const allMetricsFailed =
            result.metricsRetrieved.length > 0 &&
            failedMetrics.length === result.metricsRetrieved.length;
          if (allMetricsFailed && lokiMissing) {
            return {
              outputStatus: 'FAILED',
              errorCode: 'MONITORING_UNAVAILABLE',
              errorMessage: result.missingInformation.map((m) => `${m.source}: ${m.reason}`).join('; '),
            };
          }
          if (result.missingInformation.length > 0) {
            return {
              outputStatus: 'DEGRADED',
              errorCode: 'PARTIAL_TELEMETRY_UNAVAILABLE',
              errorMessage: result.missingInformation.map((m) => `${m.source}: ${m.reason}`).join('; '),
            };
          }
          return { outputStatus: 'SUCCEEDED' };
        },
      },
      async () => {
        const timeWindow = buildTimeWindow(input);
        const missingInformation: DiagnosticMissingInfo[] = [];
        let serviceConfig: MonitoredService | null = null;
        if (process.env.NODE_ENV !== 'test') {
          try {
            serviceConfig = await monitoredServiceRepository.findByServiceName(affectedService);
          } catch {
            serviceConfig = null;
          }
        }

        logger.info('Diagnostic Agent started incident investigation', {
          incidentId: input.incidentId,
          investigationId: input.investigationId,
          affectedService,
          timeWindow,
          hasServiceConfig: Boolean(serviceConfig),
        });

        const [metricsRetrieved, logOutcome] = await Promise.all([
          this.collectMetrics(affectedService, timeWindow, missingInformation, serviceConfig),
          this.collectLogs(affectedService, timeWindow, missingInformation, serviceConfig),
        ]);

        const recurringErrorPatterns = this.identifyRecurringErrors(logOutcome);
        const observedAnomalies = this.detectAnomalies(
          metricsRetrieved,
          logOutcome,
          recurringErrorPatterns,
          timeWindow.end,
          serviceConfig,
        );

        const evidenceTimestamps = this.collectEvidenceTimestamps(
          metricsRetrieved,
          logOutcome,
        );

        const diagnosticSummary = this.buildDiagnosticSummary({
          affectedService,
          timeWindow,
          metricsRetrieved,
          logEntries: logOutcome,
          recurringErrorPatterns,
          observedAnomalies,
          missingInformation,
        });

        const result: DiagnosticResult = {
          incidentId: input.incidentId,
          investigationId: input.investigationId,
          affectedService,
          timeWindow,
          metricsRetrieved,
          relevantLogEntries: logOutcome,
          recurringErrorPatterns,
          observedAnomalies,
          evidenceTimestamps,
          missingInformation,
          diagnosticSummary,
          generatedAt: new Date().toISOString(),
        };

        logger.info('Diagnostic Agent completed investigation', {
          incidentId: input.incidentId,
          investigationId: input.investigationId,
          affectedService,
          anomaliesCount: observedAnomalies.length,
          recurringErrorsCount: recurringErrorPatterns.length,
          missingInfoCount: missingInformation.length,
        });

        return result;
      },
    );
  }

  async diagnoseFromIncidentRecord(
    incident: Incident,
    investigationId: string,
  ): Promise<DiagnosticResult> {
    return this.diagnoseIncident({
      incidentId: incident.id,
      investigationId,
      affectedService: incident.serviceName,
      detectedAt: incident.startedAt,
      incidentLabels: incident.labels,
    });
  }

  private resolveAffectedService(input: DiagnosticInput): string {
    const candidate =
      input.affectedService.trim() ||
      input.incidentLabels?.service?.trim() ||
      input.incidentLabels?.job?.trim() ||
      'unknown-service';
    return sanitizeLabelValue(candidate) || 'unknown-service';
  }

  private async collectMetrics(
    service: string,
    window: DiagnosticTimeWindow,
    missing: DiagnosticMissingInfo[],
    serviceConfig?: MonitoredService | null,
  ): Promise<MetricSnapshot[]> {
    const snapshots = await Promise.all(
      METRIC_SPECS.map(async (spec): Promise<MetricSnapshot> => {
        const query = spec.buildQuery(service);

        try {
          const [currentRes, baselineRes] = await Promise.allSettled([
            this.prometheus.queryRange({
              query,
              startIso: window.start,
              endIso: window.end,
              stepSeconds: window.stepSeconds,
            }),
            this.prometheus.queryRange({
              query,
              startIso: window.baselineStart,
              endIso: window.baselineEnd,
              stepSeconds: window.stepSeconds,
            }),
          ]);

          if (currentRes.status === 'rejected') {
            const reason =
              currentRes.reason instanceof Error
                ? currentRes.reason.message
                : String(currentRes.reason);
            logger.warn('Prometheus metric query failed', {
              metricName: spec.metricName,
              service,
              error: currentRes.reason,
            });
            missing.push({
              source: 'prometheus',
              item: spec.metricName,
              reason,
            });
            return {
              metricName: spec.metricName,
              query,
              unit: spec.unit,
              currentValue: null,
              currentAverage: null,
              baselineAverage: null,
              deltaPercent: null,
              sampleCount: 0,
              latestTimestamp: null,
              status: 'failed',
              errorMessage: reason,
            };
          }

          const samples = currentRes.value.samples;
          if (samples.length === 0) {
            missing.push({
              source: 'prometheus',
              item: spec.metricName,
              reason: `No Prometheus time-series samples returned for ${service} in incident window`,
            });
            return {
              metricName: spec.metricName,
              query,
              unit: spec.unit,
              currentValue: null,
              currentAverage: null,
              baselineAverage: null,
              deltaPercent: null,
              sampleCount: 0,
              latestTimestamp: null,
              status: 'no_data',
            };
          }

          const latestSample = samples[samples.length - 1];
          const peakValue = samples.reduce(
            (max, p) => (p.value > max ? p.value : max),
            samples[0]!.value,
          );
          const minValue = samples.reduce(
            (min, p) => (p.value < min ? p.value : min),
            samples[0]!.value,
          );

          const currentValue =
            spec.metricName === 'service_availability'
              ? roundTwo(minValue)
              : spec.usePeakAsCurrent
                ? roundTwo(peakValue)
                : roundTwo(latestSample!.value);

          const currentAverage = computeAverage(samples);

          let baselineAverage: number | null = null;
          if (baselineRes.status === 'fulfilled' && baselineRes.value.samples.length > 0) {
            baselineAverage = computeAverage(baselineRes.value.samples);
          } else if (baselineRes.status === 'rejected') {
            missing.push({
              source: 'prometheus',
              item: `${spec.metricName} (baseline)`,
              reason:
                baselineRes.reason instanceof Error
                  ? baselineRes.reason.message
                  : String(baselineRes.reason),
            });
          }

          let deltaPercent: number | null = null;
          if (
            currentAverage !== null &&
            baselineAverage !== null &&
            baselineAverage > 0.001
          ) {
            deltaPercent = roundTwo(((currentAverage - baselineAverage) / baselineAverage) * 100);
          }

          return {
            metricName: spec.metricName,
            query,
            unit: spec.unit,
            currentValue,
            currentAverage,
            baselineAverage,
            deltaPercent,
            sampleCount: samples.length,
            latestTimestamp: latestSample?.timestampIso ?? null,
            status: 'ok',
          };
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          missing.push({ source: 'prometheus', item: spec.metricName, reason });
          return {
            metricName: spec.metricName,
            query,
            unit: spec.unit,
            currentValue: null,
            currentAverage: null,
            baselineAverage: null,
            deltaPercent: null,
            sampleCount: 0,
            latestTimestamp: null,
            status: 'failed',
            errorMessage: reason,
          };
        }
      }),
    );

    if (serviceConfig && serviceConfig.lastProbeStatus !== 'UNKNOWN') {
      const availSnapshot = snapshots.find((s) => s.metricName === 'service_availability');
      if (availSnapshot && availSnapshot.status === 'no_data') {
        snapshots.push({
          metricName: 'http_health_probe_status',
          query: `${serviceConfig.baseUrl}${serviceConfig.healthPath}`,
          unit: 'ratio',
          currentValue: serviceConfig.lastProbeStatus === 'HEALTHY' ? 1 : 0,
          currentAverage: null,
          baselineAverage: null,
          deltaPercent: null,
          sampleCount: 1,
          latestTimestamp: serviceConfig.lastCheckedAt,
          status: 'ok',
        });
      }
    }

    return snapshots;
  }

  private async collectLogs(
    service: string,
    window: DiagnosticTimeWindow,
    missing: DiagnosticMissingInfo[],
    serviceConfig?: MonitoredService | null,
  ): Promise<DiagnosticLogEntry[]> {
    const customSelector = serviceConfig?.lokiSelector?.trim();
    const baseSelector = customSelector && customSelector.startsWith('{') ? customSelector : `{service="${service}"}`;
    const innerSelector = baseSelector.slice(1, -1).trim();
    const errorWarnQuery = innerSelector
      ? `{${innerSelector}, level=~"error|warn"}`
      : `{service="${service}", level=~"error|warn"}`;
    try {
      const errorLogs = await this.loki.queryRange({
        query: errorWarnQuery,
        startIso: window.start,
        endIso: window.end,
        limit: 75,
        serviceFallback: service,
      });

      if (errorLogs.length > 0) {
        return errorLogs;
      }

      // Fall back to recent service logs so we distinguish "no errors" from "no logs at all"
      const recentLogs = await this.loki.queryRange({
        query: baseSelector,
        startIso: window.start,
        endIso: window.end,
        limit: 25,
        serviceFallback: service,
      });

      if (recentLogs.length === 0) {
        missing.push({
          source: 'loki',
          item: 'service_logs',
          reason: `No log entries returned by Loki for service "${service}" in the incident window`,
        });
      }

      return recentLogs;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      logger.warn('Loki log query failed during diagnostic investigation', {
        service,
        query: errorWarnQuery,
        error: err,
      });
      missing.push({
        source: 'loki',
        item: 'service_logs',
        reason,
      });
      return [];
    }
  }

  private identifyRecurringErrors(logs: DiagnosticLogEntry[]): RecurringErrorPattern[] {
    const groups = new Map<string, RecurringErrorPattern>();

    for (const entry of logs) {
      const level = entry.level.toLowerCase();
      if (level !== 'error' && level !== 'warn') {
        continue;
      }

      const pattern = normalizeErrorPattern(entry.message);
      const existing = groups.get(pattern);
      if (existing) {
        existing.count += 1;
        if (entry.timestamp < existing.firstSeen) existing.firstSeen = entry.timestamp;
        if (entry.timestamp > existing.lastSeen) existing.lastSeen = entry.timestamp;
      } else {
        groups.set(pattern, {
          pattern,
          count: 1,
          sampleMessage: entry.message,
          firstSeen: entry.timestamp,
          lastSeen: entry.timestamp,
        });
      }
    }

    return Array.from(groups.values()).sort((a, b) => b.count - a.count);
  }

  private detectAnomalies(
    metrics: MetricSnapshot[],
    logs: DiagnosticLogEntry[],
    recurringErrors: RecurringErrorPattern[],
    fallbackTimestamp: string,
    serviceConfig?: MonitoredService | null,
  ): DiagnosticAnomaly[] {
    const anomalies: DiagnosticAnomaly[] = [];
    const byName = new Map(metrics.map((m) => [m.metricName, m]));

    const addMetricAnomaly = (
      metricName: string,
      threshold: number,
      comparator: 'gt' | 'gte' | 'lt',
      code: string,
      severity: 'critical' | 'warning',
      description: string,
    ) => {
      const metric = byName.get(metricName);
      if (!metric || metric.status !== 'ok' || metric.currentValue === null) {
        return;
      }
      const triggered =
        comparator === 'gt'
          ? metric.currentValue > threshold
          : comparator === 'gte'
            ? metric.currentValue >= threshold
            : metric.currentValue < threshold;

      if (!triggered) {
        return;
      }

      const baselineStr =
        metric.baselineAverage !== null
          ? `baseline avg ${metric.baselineAverage}${metric.unit} (threshold ${threshold}${metric.unit})`
          : `threshold ${threshold}${metric.unit}`;

      anomalies.push({
        code,
        severity,
        metricOrSource: metricName,
        observedValue: `${metric.currentValue}${metric.unit}`,
        baselineOrThreshold: baselineStr,
        description,
        detectedAt: metric.latestTimestamp ?? fallbackTimestamp,
      });
    };

    const errorRateThreshold = serviceConfig?.thresholds.errorRate5xxPercent ?? 5;
    const dbPoolThreshold = serviceConfig?.thresholds.dbPoolPercent ?? 85;
    const latencySecondsThreshold = (serviceConfig?.thresholds.p95LatencyMs ?? 1000) / 1000;
    const cpuThreshold = serviceConfig?.thresholds.cpuPercent ?? 75;

    addMetricAnomaly(
      'http_5xx_error_rate_percent',
      errorRateThreshold,
      'gt',
      'HIGH_5XX_ERROR_RATE',
      'critical',
      `HTTP 5xx error rate exceeded ${errorRateThreshold}% threshold.`,
    );
    addMetricAnomaly(
      'db_connection_utilization_percent',
      dbPoolThreshold,
      'gte',
      'DB_CONNECTION_EXHAUSTION',
      'critical',
      `Database connection pool utilization reached critical saturation (>= ${dbPoolThreshold}%).`,
    );
    addMetricAnomaly(
      'http_latency_p95_seconds',
      latencySecondsThreshold,
      'gte',
      'ELEVATED_P95_LATENCY',
      'warning',
      `P95 HTTP response latency exceeded ${latencySecondsThreshold}s.`,
    );
    addMetricAnomaly(
      'cpu_utilization_percent',
      cpuThreshold,
      'gte',
      'HIGH_CPU_UTILIZATION',
      'warning',
      `Process CPU utilization exceeded ${cpuThreshold}%.`,
    );
    addMetricAnomaly(
      'memory_utilization_percent',
      80,
      'gte',
      'HIGH_MEMORY_UTILIZATION',
      'warning',
      'Process memory utilization exceeded 80%.',
    );
    addMetricAnomaly(
      'service_availability',
      1,
      'lt',
      'SERVICE_UNAVAILABLE',
      'critical',
      'Service availability dropped below 1.0 (service reporting degraded/down).',
    );
    addMetricAnomaly(
      'http_health_probe_status',
      1,
      'lt',
      'HTTP_HEALTH_PROBE_FAILED',
      'critical',
      'Active HTTP health check probe reported degraded or unreachable service.',
    );

    // Baseline regression detection for latency or error rate if not already flagged
    const latencyMetric = byName.get('http_latency_p95_seconds');
    if (
      latencyMetric?.status === 'ok' &&
      latencyMetric.deltaPercent !== null &&
      latencyMetric.deltaPercent >= 100 &&
      !anomalies.some((a) => a.code === 'ELEVATED_P95_LATENCY')
    ) {
      anomalies.push({
        code: 'BASELINE_LATENCY_REGRESSION',
        severity: 'warning',
        metricOrSource: 'http_latency_p95_seconds',
        observedValue: `${latencyMetric.currentAverage}s avg`,
        baselineOrThreshold: `${latencyMetric.baselineAverage}s baseline avg`,
        description: `P95 latency increased by ${latencyMetric.deltaPercent}% compared to historical baseline.`,
        detectedAt: latencyMetric.latestTimestamp ?? fallbackTimestamp,
      });
    }

    // Recurring log error patterns
    for (const pattern of recurringErrors.slice(0, 5)) {
      if (pattern.count >= 2) {
        anomalies.push({
          code: 'RECURRING_ERROR_LOGS',
          severity: 'warning',
          metricOrSource: 'loki',
          observedValue: `${pattern.count} occurrences`,
          baselineOrThreshold: '< 2 occurrences',
          description: `Recurring error pattern in logs: ${pattern.sampleMessage}`,
          detectedAt: pattern.lastSeen,
        });
      }
    }

    // Downstream dependency failure signal in logs
    const downstreamErrors = logs.filter(
      (entry) =>
        Boolean(entry.downstreamService) ||
        /downstream|502|504|econnrefused|timed out/i.test(entry.message),
    );
    if (downstreamErrors.length > 0) {
      const sample = downstreamErrors[0]!;
      anomalies.push({
        code: 'DOWNSTREAM_FAILURE_DETECTED',
        severity: 'critical',
        metricOrSource: 'loki',
        observedValue: `${downstreamErrors.length} downstream error log(s)`,
        baselineOrThreshold: '0 downstream failures',
        description: `Downstream dependency failures observed${sample.downstreamService ? ` targeting ${sample.downstreamService}` : ''}: ${sample.message}`,
        detectedAt: sample.timestamp,
      });
    }

    return anomalies;
  }

  private collectEvidenceTimestamps(
    metrics: MetricSnapshot[],
    logs: DiagnosticLogEntry[],
  ): string[] {
    const timestamps = new Set<string>();
    for (const metric of metrics) {
      if (metric.latestTimestamp) {
        timestamps.add(metric.latestTimestamp);
      }
    }
    for (const log of logs.slice(0, 10)) {
      timestamps.add(log.timestamp);
    }
    return Array.from(timestamps).sort();
  }

  private buildDiagnosticSummary(params: {
    affectedService: string;
    timeWindow: DiagnosticTimeWindow;
    metricsRetrieved: MetricSnapshot[];
    logEntries: DiagnosticLogEntry[];
    recurringErrorPatterns: RecurringErrorPattern[];
    observedAnomalies: DiagnosticAnomaly[];
    missingInformation: DiagnosticMissingInfo[];
  }): string {
    const okMetrics = params.metricsRetrieved.filter((m) => m.status === 'ok');
    const failedMetrics = params.metricsRetrieved.filter((m) => m.status === 'failed');

    const lines: string[] = [
      `Diagnostic assessment for "${params.affectedService}" (${params.timeWindow.start} to ${params.timeWindow.end}):`,
      `- Telemetry retrieved: ${okMetrics.length}/${params.metricsRetrieved.length} Prometheus metrics ok (${failedMetrics.length} failed), ${params.logEntries.length} Loki log entries.`,
    ];

    if (params.observedAnomalies.length === 0) {
      lines.push('- Observed anomalies: None detected from available Prometheus/Loki telemetry.');
    } else {
      lines.push(
        `- Observed anomalies (${params.observedAnomalies.length}): ${params.observedAnomalies
          .map((a) => `[${a.severity.toUpperCase()}] ${a.code} (${a.observedValue} vs ${a.baselineOrThreshold})`)
          .join('; ')}.`,
      );
    }

    if (params.recurringErrorPatterns.length > 0) {
      const top = params.recurringErrorPatterns[0]!;
      lines.push(
        `- Top recurring log error (${top.count}x): ${top.sampleMessage}`,
      );
    }

    if (params.missingInformation.length > 0) {
      lines.push(
        `- Missing or failed telemetry (${params.missingInformation.length}): ${params.missingInformation
          .map((m) => `${m.source}:${m.item}`)
          .join(', ')}.`,
      );
    }

    return lines.join('\n');
  }
}

export const diagnosticAgent = new DiagnosticAgent();
