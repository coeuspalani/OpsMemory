import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SERVICE_ALERT_THRESHOLDS,
  MonitoredService,
} from '@opsmemory/shared';
import {
  deriveUrlMetadata,
  normalizeEndpointPath,
} from '../../src/db/repositories/monitored-service.repository';
import { PrometheusClient } from '../../src/integrations/monitoring/prometheus.client';
import { extractMentionedService } from '../../src/services/chat/chat-memory-policy';
import { InfrastructureProbeService } from '../../src/services/chat/infrastructure-probe.service';
import {
  buildPrometheusTargetGroups,
  PrometheusTargetSyncService,
} from '../../src/services/monitoring/prometheus-target-sync.service';
import { ServiceMonitorScheduler } from '../../src/services/monitoring/service-monitor-scheduler';
import {
  extractPrometheusMetricFamilies,
  ServiceOnboardingService,
} from '../../src/services/monitoring/service-onboarding.service';
import { normalizeGrafanaAlert } from '../../src/utils/alert-normalizer';

function makeService(overrides: Partial<MonitoredService> = {}): MonitoredService {
  const now = new Date().toISOString();
  return {
    id: '11111111-1111-4111-8111-111111111111',
    tenantId: 'default',
    serviceName: 'billing-api',
    displayName: 'Billing API',
    environment: 'staging',
    baseUrl: 'http://host.docker.internal:8080',
    healthPath: '/health',
    metricsPath: '/metrics',
    scrapeTarget: 'host.docker.internal:8080',
    scheme: 'http',
    probeMode: 'PROMETHEUS_AND_HTTP',
    lokiSelector: '{service="billing-api"}',
    thresholds: { ...DEFAULT_SERVICE_ALERT_THRESHOLDS },
    enabled: true,
    autoAlertEnabled: true,
    isBuiltIn: false,
    lastProbeStatus: 'UNKNOWN',
    lastHttpStatus: null,
    lastLatencyMs: null,
    lastError: null,
    lastCheckedAt: null,
    consecutiveFailures: 0,
    notes: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('Monitored Service Onboarding, Sync & Active Probing', () => {
  it('derives scrape targets and normalizes endpoint paths cleanly', () => {
    expect(normalizeEndpointPath('healthz', '/health')).toBe('/healthz');
    expect(normalizeEndpointPath('', '/metrics')).toBe('/metrics');
    expect(deriveUrlMetadata('https://api.example.com/v1/')).toEqual({
      normalizedBaseUrl: 'https://api.example.com/v1',
      scheme: 'https',
      scrapeTarget: 'api.example.com:443',
    });
    expect(deriveUrlMetadata('http://host.docker.internal:8080/')).toEqual({
      normalizedBaseUrl: 'http://host.docker.internal:8080',
      scheme: 'http',
      scrapeTarget: 'host.docker.internal:8080',
    });
  });

  it('detects Prometheus metric families and auto-resolves localhost to host.docker.internal', async () => {
    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith('http://localhost:8080')) {
        throw new Error('connect ECONNREFUSED 127.0.0.1:8080');
      }
      if (url === 'http://host.docker.internal:8080/health') {
        return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
      }
      if (url === 'http://host.docker.internal:8080/metrics') {
        return new Response(
          '# TYPE http_requests_total counter\nhttp_requests_total{service="billing-api"} 12\nservice_availability{service="billing-api"} 1\n',
          { status: 200 },
        );
      }
      return new Response('not found', { status: 404 });
    });

    const onboarding = new ServiceOnboardingService(mockFetch as unknown as typeof fetch);
    const result = await onboarding.testConnection({
      serviceName: 'billing-api',
      baseUrl: 'http://localhost:8080',
    });

    expect(result.resolvedBaseUrl).toBe('http://host.docker.internal:8080');
    expect(result.reachableHealth).toBe(true);
    expect(result.reachableMetrics).toBe(true);
    expect(result.supportsOpsMemoryStandardMetrics).toBe(true);
    expect(result.recommendedProbeMode).toBe('PROMETHEUS_AND_HTTP');
    expect(result.detectedMetricFamilies).toContain('http_requests_total');
    expect(result.networkingHints.some((h) => h.includes('host.docker.internal'))).toBe(true);
  });

  it('recommends HTTP_HEALTH_ONLY when only /health responds', async () => {
    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/health')) {
        return new Response('ok', { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });

    const onboarding = new ServiceOnboardingService(mockFetch as unknown as typeof fetch);
    const result = await onboarding.testConnection({
      baseUrl: 'http://my-plain-api:5000',
    });

    expect(result.reachableHealth).toBe(true);
    expect(result.reachableMetrics).toBe(false);
    expect(result.recommendedProbeMode).toBe('HTTP_HEALTH_ONLY');
    expect(extractPrometheusMetricFamilies('')).toEqual([]);
  });

  it('writes Prometheus dynamic file_sd JSON excluding built-in and HTTP-only services', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opsmemory-targets-'));
    const targetsPath = path.join(tmpDir, 'dynamic-services.json');

    const services = [
      makeService({ serviceName: 'user-service', isBuiltIn: true }),
      makeService({ serviceName: 'plain-api', probeMode: 'HTTP_HEALTH_ONLY', isBuiltIn: false }),
      makeService({
        serviceName: 'billing-api',
        scrapeTarget: 'host.docker.internal:8080',
        metricsPath: '/actuator/prometheus',
        isBuiltIn: false,
      }),
    ];

    const groups = buildPrometheusTargetGroups(services);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toEqual({
      targets: ['host.docker.internal:8080'],
      labels: {
        service: 'billing-api',
        environment: 'staging',
        tenant_id: 'default',
        opsmemory_metrics_path: '/actuator/prometheus',
        opsmemory_scheme: 'http',
      },
    });

    const syncService = new PrometheusTargetSyncService(
      { listAllEnabled: async () => services },
      () => targetsPath,
    );
    const res = await syncService.syncTargets();
    expect(res.targetCount).toBe(1);
    const diskJson = JSON.parse(await fs.readFile(targetsPath, 'utf8'));
    expect(diskJson).toHaveLength(1);
    expect(diskJson[0].labels.service).toBe('billing-api');

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('fires synthetic alert after consecutive health failures and resolves upon recovery', async () => {
    const svc = makeService({
      probeMode: 'HTTP_HEALTH_ONLY',
      consecutiveFailures: 1,
      thresholds: { ...DEFAULT_SERVICE_ALERT_THRESHOLDS, consecutiveFailures: 2 },
    });

    const processGrafanaAlerts = vi.fn().mockResolvedValue({
      processedCount: 1,
      createdCount: 1,
      duplicateCount: 0,
      resolvedCount: 0,
      incidents: [],
      results: [],
    });

    const scheduler = new ServiceMonitorScheduler(
      {
        listAllEnabled: async () => [svc],
        updateProbeState: async (_id, patch) => ({
          ...svc,
          lastProbeStatus: patch.status,
          lastHttpStatus: patch.httpStatus,
          lastLatencyMs: patch.latencyMs,
          lastError: patch.error,
          lastCheckedAt: patch.checkedAt,
          consecutiveFailures: patch.consecutiveFailures,
        }),
      },
      { processGrafanaAlerts },
      (async () => new Response('down', { status: 503 })) as unknown as typeof fetch,
    );

    const failOutcome = await scheduler.probeService(svc);
    expect(failOutcome.probeStatus).toBe('DEGRADED');
    expect(failOutcome.alertAction).toBe('fired');
    expect(processGrafanaAlerts).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'firing' }),
    );

    const recoveryScheduler = new ServiceMonitorScheduler(
      {
        listAllEnabled: async () => [],
        updateProbeState: async (_id, patch) => ({
          ...failOutcome.service,
          lastProbeStatus: patch.status,
          lastHttpStatus: patch.httpStatus,
          lastLatencyMs: patch.latencyMs,
          lastError: patch.error,
          lastCheckedAt: patch.checkedAt,
          consecutiveFailures: patch.consecutiveFailures,
        }),
      },
      { processGrafanaAlerts },
      (async () => new Response('ok', { status: 200 })) as unknown as typeof fetch,
    );

    const recoverOutcome = await recoveryScheduler.probeService(failOutcome.service);
    expect(recoverOutcome.probeStatus).toBe('HEALTHY');
    expect(recoverOutcome.alertAction).toBe('resolved');
    expect(processGrafanaAlerts).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'resolved' }),
    );
  });

  it('resolves dynamic service names in alert normalizer, chat policy, and live probe', async () => {
    const normalized = normalizeGrafanaAlert(
      {
        status: 'firing',
        labels: { alertname: 'ServiceUnavailable' },
        annotations: { summary: 'billing-api health probe failed' },
      },
      {},
      {},
      ['billing-api'],
    );
    expect(normalized.serviceName).toBe('billing-api');
    expect(extractMentionedService('Why is billing api slow right now?', ['billing-api'])).toBe(
      'billing-api',
    );

    const probe = new InfrastructureProbeService(
      {
        queryRange: vi.fn().mockResolvedValue({ metric: {}, samples: [] }),
      } as unknown as PrometheusClient,
      { list: vi.fn().mockResolvedValue({ incidents: [], total: 0 }) },
      {
        listAllEnabled: async () => [
          makeService({
            serviceName: 'billing-api',
            probeMode: 'HTTP_HEALTH_ONLY',
            lastProbeStatus: 'HEALTHY',
            lastLatencyMs: 24,
            lastCheckedAt: new Date().toISOString(),
          }),
        ],
      },
    );

    const snapshot = await probe.getLiveInfrastructureState();
    expect(snapshot.services).toHaveLength(1);
    expect(snapshot.services[0]?.service).toBe('billing-api');
    expect(snapshot.services[0]?.healthy).toBe(true);
    expect(snapshot.services[0]?.probeLatencyMs).toBe(24);
  });
});
