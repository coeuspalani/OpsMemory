import {
  CreateMonitoredServiceRequest,
  DEFAULT_SERVICE_ALERT_THRESHOLDS,
  MonitoredService,
  ServiceAlertThresholds,
  ServiceProbeMode,
  ServiceProbeStatus,
  UpdateMonitoredServiceRequest,
} from '@opsmemory/shared';
import { AppError } from '../../utils/app-error';
import { queryDatabase } from '../pool';

interface MonitoredServiceRow {
  id: string;
  tenant_id: string;
  service_name: string;
  display_name: string;
  environment: string;
  base_url: string;
  health_path: string;
  metrics_path: string;
  scrape_target: string;
  scheme: 'http' | 'https';
  probe_mode: ServiceProbeMode;
  loki_selector: string;
  thresholds: Partial<ServiceAlertThresholds> | null;
  enabled: boolean;
  auto_alert_enabled: boolean;
  is_built_in: boolean;
  last_probe_status: ServiceProbeStatus;
  last_http_status: number | null;
  last_latency_ms: number | null;
  last_error: string | null;
  last_checked_at: Date | null;
  consecutive_failures: number;
  notes: string | null;
  created_at: Date;
  updated_at: Date;
}

export function normalizeEndpointPath(raw: string | undefined, fallback: string): string {
  const trimmed = (raw ?? fallback).trim();
  if (!trimmed) return fallback;
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

export function deriveUrlMetadata(baseUrl: string): {
  normalizedBaseUrl: string;
  scheme: 'http' | 'https';
  scrapeTarget: string;
} {
  const parsed = new URL(baseUrl.trim());
  const scheme: 'http' | 'https' = parsed.protocol === 'https:' ? 'https' : 'http';
  const defaultPort = scheme === 'https' ? '443' : '80';
  const port = parsed.port || defaultPort;
  const host = parsed.hostname;
  const cleanPath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
  const normalizedBaseUrl = `${parsed.protocol}//${parsed.host}${cleanPath}`;
  return {
    normalizedBaseUrl,
    scheme,
    scrapeTarget: `${host}:${port}`,
  };
}

function mergeThresholds(
  base: Partial<ServiceAlertThresholds> | null | undefined,
  override?: Partial<ServiceAlertThresholds>,
): ServiceAlertThresholds {
  return {
    ...DEFAULT_SERVICE_ALERT_THRESHOLDS,
    ...(base ?? {}),
    ...(override ?? {}),
  };
}

function mapRow(row: MonitoredServiceRow): MonitoredService {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    serviceName: row.service_name,
    displayName: row.display_name,
    environment: row.environment,
    baseUrl: row.base_url,
    healthPath: row.health_path,
    metricsPath: row.metrics_path,
    scrapeTarget: row.scrape_target,
    scheme: row.scheme,
    probeMode: row.probe_mode,
    lokiSelector: row.loki_selector,
    thresholds: mergeThresholds(row.thresholds),
    enabled: row.enabled,
    autoAlertEnabled: row.auto_alert_enabled,
    isBuiltIn: row.is_built_in,
    lastProbeStatus: row.last_probe_status,
    lastHttpStatus: row.last_http_status,
    lastLatencyMs: row.last_latency_ms,
    lastError: row.last_error,
    lastCheckedAt: row.last_checked_at ? row.last_checked_at.toISOString() : null,
    consecutiveFailures: row.consecutive_failures,
    notes: row.notes,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export class MonitoredServiceRepository {
  async listByTenant(tenantId: string): Promise<MonitoredService[]> {
    const res = await queryDatabase<MonitoredServiceRow>(
      `
        SELECT *
        FROM monitored_services
        WHERE tenant_id = $1
        ORDER BY is_built_in DESC, created_at ASC
      `,
      [tenantId],
    );
    return res.rows.map(mapRow);
  }

  async listAllEnabled(): Promise<MonitoredService[]> {
    const res = await queryDatabase<MonitoredServiceRow>(
      `
        SELECT *
        FROM monitored_services
        WHERE enabled = TRUE
        ORDER BY is_built_in DESC, created_at ASC
      `,
    );
    return res.rows.map(mapRow);
  }

  async listAllServiceNames(): Promise<string[]> {
    const res = await queryDatabase<{ service_name: string }>(
      `
        SELECT DISTINCT service_name
        FROM monitored_services
        WHERE enabled = TRUE
        ORDER BY service_name ASC
      `,
    );
    return res.rows.map((r) => r.service_name);
  }

  async findById(id: string, tenantId?: string): Promise<MonitoredService | null> {
    const res = tenantId
      ? await queryDatabase<MonitoredServiceRow>(
          'SELECT * FROM monitored_services WHERE id = $1 AND tenant_id = $2',
          [id, tenantId],
        )
      : await queryDatabase<MonitoredServiceRow>(
          'SELECT * FROM monitored_services WHERE id = $1',
          [id],
        );

    return res.rows[0] ? mapRow(res.rows[0]) : null;
  }

  async findByServiceName(
    serviceName: string,
    tenantId?: string,
  ): Promise<MonitoredService | null> {
    const res = tenantId
      ? await queryDatabase<MonitoredServiceRow>(
          'SELECT * FROM monitored_services WHERE service_name = $1 AND tenant_id = $2',
          [serviceName, tenantId],
        )
      : await queryDatabase<MonitoredServiceRow>(
          `
            SELECT * FROM monitored_services
            WHERE service_name = $1
            ORDER BY CASE WHEN tenant_id = 'default' THEN 0 ELSE 1 END, created_at ASC
            LIMIT 1
          `,
          [serviceName],
        );

    return res.rows[0] ? mapRow(res.rows[0]) : null;
  }

  async create(
    tenantId: string,
    input: CreateMonitoredServiceRequest,
  ): Promise<MonitoredService> {
    const serviceName = input.serviceName.trim().toLowerCase();
    const existing = await this.findByServiceName(serviceName, tenantId);
    if (existing) {
      throw AppError.conflict(
        `Service "${serviceName}" is already registered for tenant "${tenantId}"`,
      );
    }

    const urlMeta = deriveUrlMetadata(input.baseUrl);
    const displayName = input.displayName?.trim() || serviceName;
    const environment = input.environment?.trim() || 'production';
    const healthPath = normalizeEndpointPath(input.healthPath, '/health');
    const metricsPath = normalizeEndpointPath(input.metricsPath, '/metrics');
    const scrapeTarget = input.scrapeTarget?.trim() || urlMeta.scrapeTarget;
    const probeMode: ServiceProbeMode = input.probeMode ?? 'AUTO';
    const lokiSelector = input.lokiSelector?.trim() || `{service="${serviceName}"}`;
    const thresholds = mergeThresholds(DEFAULT_SERVICE_ALERT_THRESHOLDS, input.thresholds);
    const enabled = input.enabled ?? true;
    const autoAlertEnabled = input.autoAlertEnabled ?? true;
    const notes = input.notes?.trim() || null;

    const res = await queryDatabase<MonitoredServiceRow>(
      `
        INSERT INTO monitored_services (
          tenant_id,
          service_name,
          display_name,
          environment,
          base_url,
          health_path,
          metrics_path,
          scrape_target,
          scheme,
          probe_mode,
          loki_selector,
          thresholds,
          enabled,
          auto_alert_enabled,
          is_built_in,
          notes
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14, FALSE, $15)
        RETURNING *
      `,
      [
        tenantId,
        serviceName,
        displayName,
        environment,
        urlMeta.normalizedBaseUrl,
        healthPath,
        metricsPath,
        scrapeTarget,
        urlMeta.scheme,
        probeMode,
        lokiSelector,
        JSON.stringify(thresholds),
        enabled,
        autoAlertEnabled,
        notes,
      ],
    );

    return mapRow(res.rows[0]!);
  }

  async update(
    id: string,
    tenantId: string,
    input: UpdateMonitoredServiceRequest,
  ): Promise<MonitoredService> {
    const existing = await this.findById(id, tenantId);
    if (!existing) {
      throw AppError.notFound(`Monitored service "${id}" not found`);
    }

    const urlMeta = input.baseUrl
      ? deriveUrlMetadata(input.baseUrl)
      : {
          normalizedBaseUrl: existing.baseUrl,
          scheme: existing.scheme,
          scrapeTarget: existing.scrapeTarget,
        };

    const displayName = input.displayName?.trim() || existing.displayName;
    const environment = input.environment?.trim() || existing.environment;
    const healthPath =
      input.healthPath !== undefined
        ? normalizeEndpointPath(input.healthPath, existing.healthPath)
        : existing.healthPath;
    const metricsPath =
      input.metricsPath !== undefined
        ? normalizeEndpointPath(input.metricsPath, existing.metricsPath)
        : existing.metricsPath;
    const scrapeTarget =
      input.scrapeTarget?.trim() ||
      (input.baseUrl ? urlMeta.scrapeTarget : existing.scrapeTarget);
    const probeMode = input.probeMode ?? existing.probeMode;
    const lokiSelector = input.lokiSelector?.trim() || existing.lokiSelector;
    const thresholds = mergeThresholds(existing.thresholds, input.thresholds);
    const enabled = input.enabled ?? existing.enabled;
    const autoAlertEnabled = input.autoAlertEnabled ?? existing.autoAlertEnabled;
    const notes = input.notes === undefined ? existing.notes : input.notes?.trim() || null;

    const res = await queryDatabase<MonitoredServiceRow>(
      `
        UPDATE monitored_services
        SET
          display_name = $3,
          environment = $4,
          base_url = $5,
          health_path = $6,
          metrics_path = $7,
          scrape_target = $8,
          scheme = $9,
          probe_mode = $10,
          loki_selector = $11,
          thresholds = $12::jsonb,
          enabled = $13,
          auto_alert_enabled = $14,
          notes = $15,
          updated_at = NOW()
        WHERE id = $1 AND tenant_id = $2
        RETURNING *
      `,
      [
        id,
        tenantId,
        displayName,
        environment,
        urlMeta.normalizedBaseUrl,
        healthPath,
        metricsPath,
        scrapeTarget,
        urlMeta.scheme,
        probeMode,
        lokiSelector,
        JSON.stringify(thresholds),
        enabled,
        autoAlertEnabled,
        notes,
      ],
    );

    if (!res.rows[0]) {
      throw AppError.notFound(`Monitored service "${id}" not found`);
    }

    return mapRow(res.rows[0]);
  }

  async updateProbeState(
    id: string,
    probe: {
      status: ServiceProbeStatus;
      httpStatus: number | null;
      latencyMs: number | null;
      error: string | null;
      checkedAt: string;
      consecutiveFailures: number;
    },
  ): Promise<MonitoredService | null> {
    const res = await queryDatabase<MonitoredServiceRow>(
      `
        UPDATE monitored_services
        SET
          last_probe_status = $2,
          last_http_status = $3,
          last_latency_ms = $4,
          last_error = $5,
          last_checked_at = $6::timestamptz,
          consecutive_failures = $7,
          updated_at = NOW()
        WHERE id = $1
        RETURNING *
      `,
      [
        id,
        probe.status,
        probe.httpStatus,
        probe.latencyMs,
        probe.error,
        probe.checkedAt,
        probe.consecutiveFailures,
      ],
    );

    return res.rows[0] ? mapRow(res.rows[0]) : null;
  }

  async delete(id: string, tenantId: string): Promise<void> {
    const existing = await this.findById(id, tenantId);
    if (!existing) {
      throw AppError.notFound(`Monitored service "${id}" not found`);
    }
    await queryDatabase(
      'DELETE FROM monitored_services WHERE id = $1 AND tenant_id = $2',
      [id, tenantId],
    );
  }
}

export const monitoredServiceRepository = new MonitoredServiceRepository();
