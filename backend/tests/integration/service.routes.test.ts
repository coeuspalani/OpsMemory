import { randomUUID } from 'crypto';
import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CreateMonitoredServiceRequest,
  DEFAULT_SERVICE_ALERT_THRESHOLDS,
  MonitoredService,
  UpdateMonitoredServiceRequest,
} from '@opsmemory/shared';
import { errorHandler } from '../../src/middleware/error.middleware';
import { requestContextMiddleware } from '../../src/middleware/request-context.middleware';
import { createServiceRouter } from '../../src/routes/service.routes';
import { ServiceOnboardingService } from '../../src/services/monitoring/service-onboarding.service';
import { AppError } from '../../src/utils/app-error';

class InMemoryServiceRepo {
  private readonly items = new Map<string, MonitoredService>();

  constructor(seed: MonitoredService[] = []) {
    for (const s of seed) {
      this.items.set(s.id, s);
    }
  }

  async listByTenant(tenantId: string): Promise<MonitoredService[]> {
    return Array.from(this.items.values()).filter((s) => s.tenantId === tenantId);
  }

  async findById(id: string, tenantId?: string): Promise<MonitoredService | null> {
    const found = this.items.get(id);
    if (!found) return null;
    if (tenantId && found.tenantId !== tenantId) return null;
    return found;
  }

  async create(
    tenantId: string,
    input: CreateMonitoredServiceRequest,
  ): Promise<MonitoredService> {
    const duplicate = Array.from(this.items.values()).find(
      (s) => s.tenantId === tenantId && s.serviceName === input.serviceName,
    );
    if (duplicate) {
      throw AppError.conflict(`Duplicate service ${input.serviceName}`);
    }
    const now = new Date().toISOString();
    const parsed = new URL(input.baseUrl);
    const created: MonitoredService = {
      id: randomUUID(),
      tenantId,
      serviceName: input.serviceName,
      displayName: input.displayName ?? input.serviceName,
      environment: input.environment ?? 'production',
      baseUrl: input.baseUrl.replace(/\/$/, ''),
      healthPath: input.healthPath ?? '/health',
      metricsPath: input.metricsPath ?? '/metrics',
      scrapeTarget: input.scrapeTarget ?? `${parsed.hostname}:${parsed.port || '80'}`,
      scheme: parsed.protocol === 'https:' ? 'https' : 'http',
      probeMode: input.probeMode ?? 'AUTO',
      lokiSelector: input.lokiSelector ?? `{service="${input.serviceName}"}`,
      thresholds: { ...DEFAULT_SERVICE_ALERT_THRESHOLDS, ...(input.thresholds ?? {}) },
      enabled: input.enabled ?? true,
      autoAlertEnabled: input.autoAlertEnabled ?? true,
      isBuiltIn: false,
      lastProbeStatus: 'UNKNOWN',
      lastHttpStatus: null,
      lastLatencyMs: null,
      lastError: null,
      lastCheckedAt: null,
      consecutiveFailures: 0,
      notes: input.notes ?? null,
      createdAt: now,
      updatedAt: now,
    };
    this.items.set(created.id, created);
    return created;
  }

  async update(
    id: string,
    tenantId: string,
    input: UpdateMonitoredServiceRequest,
  ): Promise<MonitoredService> {
    const existing = await this.findById(id, tenantId);
    if (!existing) throw AppError.notFound('Not found');
    const updated: MonitoredService = {
      ...existing,
      ...input,
      thresholds: { ...existing.thresholds, ...(input.thresholds ?? {}) },
      updatedAt: new Date().toISOString(),
    };
    this.items.set(id, updated);
    return updated;
  }

  async delete(id: string, tenantId: string): Promise<void> {
    const existing = await this.findById(id, tenantId);
    if (!existing) throw AppError.notFound('Not found');
    this.items.delete(id);
  }
}

describe('Monitored Services API Routes', () => {
  let repo: InMemoryServiceRepo;
  let app: express.Express;
  const syncMock = vi.fn().mockResolvedValue({
    targetsFilePath: '/tmp/dynamic-services.json',
    targetCount: 1,
    syncedAt: '2026-12-16T10:00:00.000Z',
    reloaded: true,
  });
  const webhookMock = vi.fn().mockResolvedValue({
    processedCount: 1,
    createdCount: 1,
    duplicateCount: 0,
    resolvedCount: 0,
    incidents: [{ id: '99999999-9999-4999-8999-999999999999', serviceName: 'checkout-api' }],
    results: [],
  });

  const builtInId = '11111111-1111-4111-8111-111111111111';

  beforeEach(() => {
    vi.clearAllMocks();
    repo = new InMemoryServiceRepo([
      {
        id: builtInId,
        tenantId: 'default',
        serviceName: 'user-service',
        displayName: 'User Service',
        environment: 'simulation',
        baseUrl: 'http://user-service:4101',
        healthPath: '/health',
        metricsPath: '/metrics',
        scrapeTarget: 'user-service:4101',
        scheme: 'http',
        probeMode: 'PROMETHEUS_AND_HTTP',
        lokiSelector: '{service="user-service"}',
        thresholds: { ...DEFAULT_SERVICE_ALERT_THRESHOLDS },
        enabled: true,
        autoAlertEnabled: true,
        isBuiltIn: true,
        lastProbeStatus: 'HEALTHY',
        lastHttpStatus: 200,
        lastLatencyMs: 12,
        lastError: null,
        lastCheckedAt: new Date().toISOString(),
        consecutiveFailures: 0,
        notes: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ]);

    const onboarding = new ServiceOnboardingService(
      (async () => new Response('ok', { status: 200 })) as unknown as typeof fetch,
    );

    app = express();
    app.use(express.json());
    app.use(requestContextMiddleware);
    app.use(
      '/api/v1/services',
      createServiceRouter({
        repository: repo,
        onboarding,
        prometheusSync: {
          getStatus: () => ({
            targetsPath: '/tmp/dynamic-services.json',
            lastSyncedAt: '2026-12-16T10:00:00.000Z',
            lastReloaded: true,
          }),
          syncTargets: syncMock,
        },
        scheduler: {
          probeService: async (service) => ({
            service: {
              ...service,
              lastProbeStatus: 'HEALTHY',
              lastHttpStatus: 200,
              lastLatencyMs: 18,
              lastCheckedAt: new Date().toISOString(),
            },
            probeStatus: 'HEALTHY',
            httpStatus: 200,
            latencyMs: 18,
            error: null,
            alertAction: 'none',
          }),
        },
        webhooks: { processGrafanaAlerts: webhookMock },
      }),
    );
    app.use(errorHandler);
  });

  it('creates, updates, probes, simulates alert, and deletes a custom service', async () => {
    const listRes = await request(app).get('/api/v1/services');
    expect(listRes.status).toBe(200);
    expect(listRes.body.total).toBe(1);

    const testRes = await request(app)
      .post('/api/v1/services/test-connection')
      .send({ baseUrl: 'http://host.docker.internal:8080' });
    expect(testRes.status).toBe(200);
    expect(testRes.body.reachableHealth).toBe(true);

    const createRes = await request(app)
      .post('/api/v1/services')
      .send({
        serviceName: 'checkout-api',
        displayName: 'Checkout API',
        baseUrl: 'http://host.docker.internal:8080',
        thresholds: { errorRate5xxPercent: 2.5, p95LatencyMs: 500 },
      });
    expect(createRes.status).toBe(201);
    expect(createRes.body.service.serviceName).toBe('checkout-api');
    expect(createRes.body.service.thresholds.errorRate5xxPercent).toBe(2.5);
    expect(createRes.body.snippets.curlTestWebhookCommand).toContain('checkout-api');
    expect(syncMock).toHaveBeenCalledTimes(1);

    const createdId = createRes.body.service.id as string;

    const patchRes = await request(app)
      .patch(`/api/v1/services/${createdId}`)
      .send({ enabled: false });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.service.enabled).toBe(false);

    const alertRes = await request(app)
      .post(`/api/v1/services/${createdId}/simulate-alert`)
      .send({ severity: 'SEV1' });
    expect(alertRes.status).toBe(202);
    expect(webhookMock).toHaveBeenCalledTimes(1);

    const deleteBuiltInRes = await request(app).delete(`/api/v1/services/${builtInId}`);
    expect(deleteBuiltInRes.status).toBe(400);

    const deleteCustomRes = await request(app).delete(`/api/v1/services/${createdId}`);
    expect(deleteCustomRes.status).toBe(200);
    expect(deleteCustomRes.body.deleted).toBe(true);
  });

  it('rejects invalid service slug and invalid URL payloads with 400 validation error', async () => {
    const res = await request(app)
      .post('/api/v1/services')
      .send({ serviceName: 'INVALID SLUG!', baseUrl: 'ftp://bad-host' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });
});
