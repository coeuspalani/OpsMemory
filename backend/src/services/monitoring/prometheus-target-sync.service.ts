import fs from 'fs/promises';
import path from 'path';
import { MonitoredService } from '@opsmemory/shared';
import { getEnvConfig } from '../../config/env';
import {
  MonitoredServiceRepository,
  monitoredServiceRepository,
} from '../../db/repositories/monitored-service.repository';
import { logger } from '../../utils/logger';

export interface PrometheusTargetGroup {
  targets: string[];
  labels: Record<string, string>;
}

export interface PrometheusSyncResult {
  targetsFilePath: string;
  targetCount: number;
  syncedAt: string;
  reloaded: boolean | null;
}

export function resolvePrometheusTargetsFilePath(): string {
  const env = getEnvConfig();
  if (env.PROMETHEUS_TARGETS_FILE) {
    return env.PROMETHEUS_TARGETS_FILE;
  }
  return path.resolve(process.cwd(), '../infra/prometheus/targets/dynamic-services.json');
}

export function buildPrometheusTargetGroups(
  services: MonitoredService[],
): PrometheusTargetGroup[] {
  return services
    .filter(
      (svc) =>
        svc.enabled &&
        !svc.isBuiltIn &&
        svc.probeMode !== 'HTTP_HEALTH_ONLY' &&
        svc.scrapeTarget.trim().length > 0,
    )
    .map((svc) => ({
      targets: [svc.scrapeTarget.trim()],
      labels: {
        service: svc.serviceName,
        environment: svc.environment,
        tenant_id: svc.tenantId,
        opsmemory_metrics_path: svc.metricsPath || '/metrics',
        opsmemory_scheme: svc.scheme || 'http',
      },
    }));
}

export class PrometheusTargetSyncService {
  private lastSyncedAt: string | null = null;
  private lastReloaded: boolean | null = null;

  constructor(
    private readonly repository: Pick<
      MonitoredServiceRepository,
      'listAllEnabled'
    > = monitoredServiceRepository,
    private readonly resolveTargetsPath: () => string = resolvePrometheusTargetsFilePath,
  ) {}

  getStatus(): {
    targetsPath: string;
    lastSyncedAt: string | null;
    lastReloaded: boolean | null;
  } {
    return {
      targetsPath: this.resolveTargetsPath(),
      lastSyncedAt: this.lastSyncedAt,
      lastReloaded: this.lastReloaded,
    };
  }

  async syncTargets(servicesOverride?: MonitoredService[]): Promise<PrometheusSyncResult> {
    const targetsFilePath = this.resolveTargetsPath();
    const enabledServices = servicesOverride ?? (await this.repository.listAllEnabled());
    const targetGroups = buildPrometheusTargetGroups(enabledServices);

    await fs.mkdir(path.dirname(targetsFilePath), { recursive: true });
    const payload = `${JSON.stringify(targetGroups, null, 2)}\n`;
    const tempPath = `${targetsFilePath}.tmp-${process.pid}`;
    await fs.writeFile(tempPath, payload, 'utf8');
    await fs.rename(tempPath, targetsFilePath);

    const syncedAt = new Date().toISOString();
    this.lastSyncedAt = syncedAt;

    const reloaded = await this.reloadPrometheusBestEffort();
    this.lastReloaded = reloaded;

    logger.info('Synchronized Prometheus dynamic file_sd targets', {
      targetsFilePath,
      targetCount: targetGroups.length,
      reloaded,
    });

    return {
      targetsFilePath,
      targetCount: targetGroups.length,
      syncedAt,
      reloaded,
    };
  }

  private async reloadPrometheusBestEffort(): Promise<boolean | null> {
    const env = getEnvConfig();
    if (!env.PROMETHEUS_URL || env.NODE_ENV === 'test') {
      return null;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const response = await fetch(`${env.PROMETHEUS_URL.replace(/\/$/, '')}/-/reload`, {
        method: 'POST',
        signal: controller.signal,
      });
      return response.ok;
    } catch (err) {
      logger.debug('Prometheus reload endpoint unreachable (file_sd still refreshes every 5s)', {
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}

export const prometheusTargetSyncService = new PrometheusTargetSyncService();
