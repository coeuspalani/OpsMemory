import { MonitoredService, ServiceProbeStatus } from '@opsmemory/shared';
import { getEnvConfig } from '../../config/env';
import {
  MonitoredServiceRepository,
  monitoredServiceRepository,
} from '../../db/repositories/monitored-service.repository';
import { logger } from '../../utils/logger';
import { WebhookService, webhookService } from '../webhook.service';

export interface ProbeServiceOutcome {
  service: MonitoredService;
  probeStatus: ServiceProbeStatus;
  httpStatus: number | null;
  latencyMs: number | null;
  error: string | null;
  alertAction: 'none' | 'fired' | 'resolved';
}

export class ServiceMonitorScheduler {
  private timer: NodeJS.Timeout | null = null;
  private isTickRunning = false;

  constructor(
    private readonly repository: Pick<
      MonitoredServiceRepository,
      'listAllEnabled' | 'updateProbeState'
    > = monitoredServiceRepository,
    private readonly webhooks: Pick<
      WebhookService,
      'processGrafanaAlerts'
    > = webhookService,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  start(): void {
    const env = getEnvConfig();
    if (!env.SERVICE_PROBER_ENABLED || env.NODE_ENV === 'test') {
      return;
    }
    if (this.timer) {
      return;
    }

    this.timer = setInterval(() => {
      void this.runScheduledTick();
    }, env.SERVICE_PROBER_TICK_MS);
    this.timer.unref?.();

    // Run an initial non-blocking tick shortly after startup
    setTimeout(() => {
      void this.runScheduledTick();
    }, 4000).unref?.();

    logger.info('Started background monitored service HTTP prober', {
      tickMs: env.SERVICE_PROBER_TICK_MS,
    });
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async runScheduledTick(): Promise<void> {
    if (this.isTickRunning) {
      return;
    }
    this.isTickRunning = true;
    try {
      const services = await this.repository.listAllEnabled();
      const nowMs = Date.now();
      for (const svc of services) {
        if (svc.probeMode === 'PROMETHEUS_ONLY') {
          continue;
        }
        const intervalMs = Math.max(10, svc.thresholds.checkIntervalSeconds) * 1000;
        const lastMs = svc.lastCheckedAt ? Date.parse(svc.lastCheckedAt) : 0;
        if (!Number.isNaN(lastMs) && nowMs - lastMs < intervalMs) {
          continue;
        }
        await this.probeService(svc);
      }
    } catch (err) {
      logger.warn('Background service monitor tick failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.isTickRunning = false;
    }
  }

  async probeService(service: MonitoredService): Promise<ProbeServiceOutcome> {
    const checkedAt = new Date().toISOString();
    const targetPath =
      service.probeMode === 'PROMETHEUS_ONLY' ? service.metricsPath : service.healthPath;
    const targetUrl = `${service.baseUrl.replace(/\/$/, '')}${targetPath}`;
    const timeoutMs = getEnvConfig().MONITORING_TIMEOUT_MS;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = Date.now();

    let httpStatus: number | null = null;
    let latencyMs: number | null = null;
    let error: string | null = null;
    let ok = false;

    try {
      const response = await this.fetchImpl(targetUrl, {
        method: 'GET',
        signal: controller.signal,
      });
      httpStatus = response.status;
      latencyMs = Date.now() - startedAt;
      ok = response.ok;
      if (!ok) {
        error = `Health probe returned HTTP ${response.status}`;
      }
    } catch (err) {
      latencyMs = Date.now() - startedAt;
      error = err instanceof Error ? err.message : String(err);
    } finally {
      clearTimeout(timer);
    }

    const latencyThresholdMs = service.thresholds.p95LatencyMs;
    const isSlow = ok && latencyMs !== null && latencyMs > latencyThresholdMs;

    let probeStatus: ServiceProbeStatus;
    let consecutiveFailures: number;

    if (!ok) {
      consecutiveFailures = service.consecutiveFailures + 1;
      probeStatus = httpStatus !== null ? 'DEGRADED' : 'UNREACHABLE';
    } else if (isSlow) {
      consecutiveFailures = service.consecutiveFailures + 1;
      probeStatus = 'DEGRADED';
      error = `Health check latency ${latencyMs}ms exceeded threshold ${latencyThresholdMs}ms`;
    } else {
      consecutiveFailures = 0;
      probeStatus = 'HEALTHY';
    }

    const updated =
      (await this.repository.updateProbeState(service.id, {
        status: probeStatus,
        httpStatus,
        latencyMs,
        error,
        checkedAt,
        consecutiveFailures,
      })) ?? {
        ...service,
        lastProbeStatus: probeStatus,
        lastHttpStatus: httpStatus,
        lastLatencyMs: latencyMs,
        lastError: error,
        lastCheckedAt: checkedAt,
        consecutiveFailures,
      };

    let alertAction: 'none' | 'fired' | 'resolved' = 'none';
    const requiredFailures = Math.max(1, service.thresholds.consecutiveFailures);

    if (service.autoAlertEnabled) {
      if (probeStatus !== 'HEALTHY' && consecutiveFailures >= requiredFailures) {
        alertAction = 'fired';
        await this.emitSyntheticProbeAlert(updated, 'firing', error ?? 'Health probe failed');
      } else if (probeStatus === 'HEALTHY' && service.consecutiveFailures >= requiredFailures) {
        alertAction = 'resolved';
        await this.emitSyntheticProbeAlert(updated, 'resolved', 'Service health check recovered');
      }
    }

    return {
      service: updated,
      probeStatus,
      httpStatus,
      latencyMs,
      error,
      alertAction,
    };
  }

  private async emitSyntheticProbeAlert(
    service: MonitoredService,
    status: 'firing' | 'resolved',
    reason: string,
  ): Promise<void> {
    try {
      await this.webhooks.processGrafanaAlerts({
        receiver: 'opsmemory-active-prober',
        status,
        alerts: [
          {
            status,
            labels: {
              alertname: 'ServiceHealthCheckFailed',
              service: service.serviceName,
              environment: service.environment,
              severity: 'SEV1',
              source: 'opsmemory-prober',
              tenant_id: service.tenantId,
            },
            annotations: {
              summary:
                status === 'firing'
                  ? `Health probe failed on ${service.serviceName}`
                  : `Health probe recovered on ${service.serviceName}`,
              description: `${service.displayName} (${service.baseUrl}${service.healthPath}): ${reason}`,
            },
            startsAt: new Date().toISOString(),
            ...(status === 'resolved' ? { endsAt: new Date().toISOString() } : {}),
          },
        ],
      });
    } catch (err) {
      logger.error('Failed emitting synthetic probe alert', {
        serviceName: service.serviceName,
        status,
        error: err,
      });
    }
  }
}

export const serviceMonitorScheduler = new ServiceMonitorScheduler();
