import {
  Incident,
  IncidentStatus,
  MonitoredService,
  ServiceProbeMode,
  ServiceProbeStatus,
} from '@opsmemory/shared';
import { incidentRepository } from '../../db/repositories/incident.repository';
import { monitoredServiceRepository } from '../../db/repositories/monitored-service.repository';
import {
  PrometheusClient,
  prometheusClient,
} from '../../integrations/monitoring/prometheus.client';
import { logger } from '../../utils/logger';

export const MONITORED_SERVICES = [
  'user-service',
  'order-service',
  'payment-service',
] as const;

export interface ServiceLiveHealth {
  service: string;
  displayName?: string;
  environment?: string;
  probeMode?: ServiceProbeMode;
  probeStatus?: ServiceProbeStatus;
  probeLatencyMs?: number | null;
  healthy: boolean | null;
  availability: number | null;
  errorRate5xxPercent: number | null;
  p95LatencySeconds: number | null;
  dbPoolUtilizationPercent: number | null;
  sampledAt: string | null;
}

export interface InfrastructureProbeSnapshot {
  queriedAt: string;
  services: ServiceLiveHealth[];
  activeIncidents: Incident[];
  activeCriticalIncidents: Incident[];
  prometheusDegraded: boolean;
  prometheusError?: string;
}

export interface IncidentReaderPort {
  list(filter?: { limit?: number }): Promise<{ incidents: Incident[]; total: number }>;
}

export interface ServiceRegistryReaderPort {
  listAllEnabled(): Promise<MonitoredService[]>;
}

function roundTwo(v: number): number {
  return Math.round(v * 100) / 100;
}

export class InfrastructureProbeService {
  constructor(
    private readonly prometheus: PrometheusClient = prometheusClient,
    private readonly incidents: IncidentReaderPort = incidentRepository,
    private readonly serviceRegistry?: ServiceRegistryReaderPort,
  ) {}

  private async resolveTargetServices(targetService?: string): Promise<{
    names: string[];
    byName: Map<string, MonitoredService>;
  }> {
    const byName = new Map<string, MonitoredService>();
    const reader = this.serviceRegistry ?? monitoredServiceRepository;

    try {
      if (process.env.NODE_ENV !== 'test' || this.serviceRegistry) {
        const registered = await reader.listAllEnabled();
        for (const svc of registered) {
          if (!byName.has(svc.serviceName)) {
            byName.set(svc.serviceName, svc);
          }
        }
      }
    } catch (err) {
      logger.debug('Falling back to default monitored service list', {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    if (targetService) {
      return { names: [targetService], byName };
    }

    if (byName.size > 0) {
      return { names: Array.from(byName.keys()), byName };
    }

    return { names: [...MONITORED_SERVICES], byName };
  }

  async getLiveInfrastructureState(
    targetService?: string,
  ): Promise<InfrastructureProbeSnapshot> {
    const now = new Date();
    const start = new Date(now.getTime() - 5 * 60_000).toISOString();
    const end = now.toISOString();

    const { names: servicesToCheck, byName } = await this.resolveTargetServices(targetService);

    let prometheusDegraded = false;
    let prometheusError: string | undefined;

    const services = await Promise.all(
      servicesToCheck.map(async (service): Promise<ServiceLiveHealth> => {
        const cfg = byName.get(service);
        const errorThreshold = cfg?.thresholds.errorRate5xxPercent ?? 5;

        if (cfg?.probeMode === 'HTTP_HEALTH_ONLY') {
          const healthyFromProbe =
            cfg.lastProbeStatus === 'HEALTHY'
              ? true
              : cfg.lastProbeStatus === 'DEGRADED' || cfg.lastProbeStatus === 'UNREACHABLE'
                ? false
                : null;
          return {
            service,
            displayName: cfg.displayName,
            environment: cfg.environment,
            probeMode: cfg.probeMode,
            probeStatus: cfg.lastProbeStatus,
            probeLatencyMs: cfg.lastLatencyMs,
            healthy: healthyFromProbe,
            availability: healthyFromProbe === null ? null : healthyFromProbe ? 1 : 0,
            errorRate5xxPercent: null,
            p95LatencySeconds:
              cfg.lastLatencyMs !== null ? roundTwo(cfg.lastLatencyMs / 1000) : null,
            dbPoolUtilizationPercent: null,
            sampledAt: cfg.lastCheckedAt,
          };
        }

        try {
          const [availRes, upRes, errRes, latRes, dbRes] = await Promise.all([
            this.prometheus.queryRange({
              query: `min(service_availability{service="${service}"})`,
              startIso: start,
              endIso: end,
              stepSeconds: 15,
            }),
            this.prometheus.queryRange({
              query: `min(up{service="${service}"})`,
              startIso: start,
              endIso: end,
              stepSeconds: 15,
            }),
            this.prometheus.queryRange({
              query: `100 * (sum(rate(http_errors_total{service="${service}"}[1m])) / clamp_min(sum(rate(http_requests_total{service="${service}",route!="/metrics"}[1m])), 0.001))`,
              startIso: start,
              endIso: end,
              stepSeconds: 15,
            }),
            this.prometheus.queryRange({
              query: `histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket{service="${service}",route!="/metrics"}[1m])))`,
              startIso: start,
              endIso: end,
              stepSeconds: 15,
            }),
            this.prometheus.queryRange({
              query: `100 * max(db_connection_utilization_ratio{service="${service}"})`,
              startIso: start,
              endIso: end,
              stepSeconds: 15,
            }),
          ]);

          const latestAvail =
            availRes.samples[availRes.samples.length - 1] ??
            upRes.samples[upRes.samples.length - 1];
          const latestErr = errRes.samples[errRes.samples.length - 1];
          const latestLat = latRes.samples[latRes.samples.length - 1];
          const latestDb = dbRes.samples[dbRes.samples.length - 1];

          let availability = latestAvail ? roundTwo(latestAvail.value) : null;
          const errorRate5xxPercent = latestErr ? roundTwo(latestErr.value) : null;
          let p95LatencySeconds = latestLat ? roundTwo(latestLat.value) : null;
          const dbPoolUtilizationPercent = latestDb ? roundTwo(latestDb.value) : null;

          // Merge HTTP active probe state when Prometheus metrics are absent for newly linked apps
          if (availability === null && cfg && cfg.lastProbeStatus !== 'UNKNOWN') {
            availability = cfg.lastProbeStatus === 'HEALTHY' ? 1 : 0;
          }
          if (p95LatencySeconds === null && cfg?.lastLatencyMs !== null && cfg?.lastLatencyMs !== undefined) {
            p95LatencySeconds = roundTwo(cfg.lastLatencyMs / 1000);
          }

          const healthy =
            availability !== null
              ? availability >= 1 && (errorRate5xxPercent ?? 0) <= errorThreshold
              : null;

          return {
            service,
            ...(cfg
              ? {
                  displayName: cfg.displayName,
                  environment: cfg.environment,
                  probeMode: cfg.probeMode,
                  probeStatus: cfg.lastProbeStatus,
                  probeLatencyMs: cfg.lastLatencyMs,
                }
              : {}),
            healthy,
            availability,
            errorRate5xxPercent,
            p95LatencySeconds,
            dbPoolUtilizationPercent,
            sampledAt:
              latestAvail?.timestampIso ??
              latestErr?.timestampIso ??
              cfg?.lastCheckedAt ??
              null,
          };
        } catch (err) {
          prometheusDegraded = true;
          prometheusError = err instanceof Error ? err.message : String(err);
          logger.warn('Infrastructure probe failed querying Prometheus', {
            service,
            error: err,
          });
          const fallbackHealthy =
            cfg && cfg.lastProbeStatus !== 'UNKNOWN'
              ? cfg.lastProbeStatus === 'HEALTHY'
              : null;
          return {
            service,
            ...(cfg
              ? {
                  displayName: cfg.displayName,
                  environment: cfg.environment,
                  probeMode: cfg.probeMode,
                  probeStatus: cfg.lastProbeStatus,
                  probeLatencyMs: cfg.lastLatencyMs,
                }
              : {}),
            healthy: fallbackHealthy,
            availability: fallbackHealthy === null ? null : fallbackHealthy ? 1 : 0,
            errorRate5xxPercent: null,
            p95LatencySeconds:
              cfg?.lastLatencyMs !== null && cfg?.lastLatencyMs !== undefined
                ? roundTwo(cfg.lastLatencyMs / 1000)
                : null,
            dbPoolUtilizationPercent: null,
            sampledAt: cfg?.lastCheckedAt ?? null,
          };
        }
      }),
    );

    const { incidents: recentIncidents } = await this.incidents.list({ limit: 50 });
    const activeIncidents = recentIncidents.filter(
      (inc) => inc.status !== IncidentStatus.RESOLVED,
    );
    const activeCriticalIncidents = activeIncidents.filter(
      (inc) => inc.severity === 'SEV1' || inc.severity === 'SEV2',
    );

    return {
      queriedAt: end,
      services,
      activeIncidents,
      activeCriticalIncidents,
      prometheusDegraded,
      ...(prometheusError ? { prometheusError } : {}),
    };
  }
}

export const infrastructureProbeService = new InfrastructureProbeService();
