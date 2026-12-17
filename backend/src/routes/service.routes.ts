import { NextFunction, Request, Response, Router } from 'express';
import { z } from 'zod';
import { getEnvConfig } from '../config/env';
import {
  MonitoredServiceRepository,
  monitoredServiceRepository,
} from '../db/repositories/monitored-service.repository';
import { validateRequest } from '../middleware/validate.middleware';
import {
  PrometheusTargetSyncService,
  prometheusTargetSyncService,
} from '../services/monitoring/prometheus-target-sync.service';
import {
  ServiceMonitorScheduler,
  serviceMonitorScheduler,
} from '../services/monitoring/service-monitor-scheduler';
import {
  ServiceOnboardingService,
  serviceOnboardingService,
} from '../services/monitoring/service-onboarding.service';
import { WebhookService, webhookService } from '../services/webhook.service';
import { AppError } from '../utils/app-error';

const ServiceIdParamsSchema = z.object({
  id: z.string().uuid('Service ID must be a valid UUID'),
});

const ProbeModeSchema = z.enum([
  'AUTO',
  'PROMETHEUS_AND_HTTP',
  'HTTP_HEALTH_ONLY',
  'PROMETHEUS_ONLY',
]);

const ThresholdsOverrideSchema = z
  .object({
    errorRate5xxPercent: z.coerce.number().min(0.1).max(100).optional(),
    p95LatencyMs: z.coerce.number().int().min(50).max(120000).optional(),
    cpuPercent: z.coerce.number().min(1).max(100).optional(),
    dbPoolPercent: z.coerce.number().min(1).max(100).optional(),
    consecutiveFailures: z.coerce.number().int().min(1).max(20).optional(),
    checkIntervalSeconds: z.coerce.number().int().min(10).max(3600).optional(),
    autoInvestigate: z.boolean().optional(),
  })
  .strict();

const HttpUrlSchema = z
  .string()
  .trim()
  .url('baseUrl must be a valid URL (e.g. http://host.docker.internal:8080)')
  .refine(
    (val) => val.startsWith('http://') || val.startsWith('https://'),
    'baseUrl must start with http:// or https://',
  );

const CreateServiceBodySchema = z
  .object({
    serviceName: z
      .string()
      .trim()
      .min(2)
      .max(63)
      .regex(
        /^[a-z0-9][a-z0-9._-]*$/,
        'serviceName must start with a lowercase letter/number and contain only a-z, 0-9, ., _, -',
      ),
    displayName: z.string().trim().min(1).max(120).optional(),
    environment: z.string().trim().min(1).max(60).optional(),
    baseUrl: HttpUrlSchema,
    healthPath: z.string().trim().min(1).max(200).optional(),
    metricsPath: z.string().trim().min(1).max(200).optional(),
    scrapeTarget: z.string().trim().min(1).max(255).optional(),
    probeMode: ProbeModeSchema.optional(),
    lokiSelector: z.string().trim().min(2).max(255).optional(),
    thresholds: ThresholdsOverrideSchema.optional(),
    enabled: z.boolean().optional(),
    autoAlertEnabled: z.boolean().optional(),
    notes: z.string().trim().max(500).optional(),
  })
  .strict();

const UpdateServiceBodySchema = z
  .object({
    displayName: z.string().trim().min(1).max(120).optional(),
    environment: z.string().trim().min(1).max(60).optional(),
    baseUrl: HttpUrlSchema.optional(),
    healthPath: z.string().trim().min(1).max(200).optional(),
    metricsPath: z.string().trim().min(1).max(200).optional(),
    scrapeTarget: z.string().trim().min(1).max(255).optional(),
    probeMode: ProbeModeSchema.optional(),
    lokiSelector: z.string().trim().min(2).max(255).optional(),
    thresholds: ThresholdsOverrideSchema.optional(),
    enabled: z.boolean().optional(),
    autoAlertEnabled: z.boolean().optional(),
    notes: z.string().trim().max(500).nullable().optional(),
  })
  .strict();

const TestConnectionBodySchema = z
  .object({
    serviceName: z.string().trim().min(1).max(63).optional(),
    baseUrl: HttpUrlSchema,
    healthPath: z.string().trim().min(1).max(200).optional(),
    metricsPath: z.string().trim().min(1).max(200).optional(),
    timeoutMs: z.coerce.number().int().min(500).max(15000).optional(),
  })
  .strict();

const SimulateAlertBodySchema = z
  .object({
    alertName: z.string().trim().min(2).max(100).default('CustomServiceTestAlert'),
    severity: z.enum(['SEV1', 'SEV2', 'SEV3', 'SEV4']).default('SEV1'),
    summary: z.string().trim().min(2).max(300).optional(),
    description: z.string().trim().min(2).max(1000).optional(),
  })
  .strict()
  .optional();

function resolveTenantId(req: Request): string {
  const fromHeader = req.header('X-Tenant-Id')?.trim();
  return fromHeader && fromHeader.length > 0
    ? fromHeader
    : getEnvConfig().DEFAULT_TENANT_ID;
}

export interface ServiceRouterDeps {
  repository?: Pick<
    MonitoredServiceRepository,
    'listByTenant' | 'findById' | 'create' | 'update' | 'delete'
  >;
  onboarding?: Pick<ServiceOnboardingService, 'testConnection' | 'buildSnippets'>;
  prometheusSync?: Pick<PrometheusTargetSyncService, 'getStatus' | 'syncTargets'>;
  scheduler?: Pick<ServiceMonitorScheduler, 'probeService'>;
  webhooks?: Pick<WebhookService, 'processGrafanaAlerts'>;
}

export function createServiceRouter(deps: ServiceRouterDeps = {}): Router {
  const router = Router();
  const repo = deps.repository ?? monitoredServiceRepository;
  const onboarding = deps.onboarding ?? serviceOnboardingService;
  const prometheusSync = deps.prometheusSync ?? prometheusTargetSyncService;
  const scheduler = deps.scheduler ?? serviceMonitorScheduler;
  const webhooks = deps.webhooks ?? webhookService;

  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const tenantId = resolveTenantId(req);
      const services = await repo.listByTenant(tenantId);
      const syncStatus = prometheusSync.getStatus();
      res.status(200).json({
        services,
        total: services.length,
        prometheusTargetsPath: syncStatus.targetsPath,
        prometheusLastSyncedAt: syncStatus.lastSyncedAt,
        prometheusReloaded: syncStatus.lastReloaded,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post(
    '/test-connection',
    validateRequest({ body: TestConnectionBodySchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const result = await onboarding.testConnection(req.body);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/sync-prometheus',
    async (_req: Request, res: Response, next: NextFunction) => {
      try {
        const syncResult = await prometheusSync.syncTargets();
        res.status(200).json(syncResult);
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/:id',
    validateRequest({ params: ServiceIdParamsSchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = resolveTenantId(req);
        const service = await repo.findById(req.params.id!, tenantId);
        if (!service) {
          throw AppError.notFound(`Monitored service "${req.params.id}" not found`);
        }
        const snippets = onboarding.buildSnippets(service);
        res.status(200).json({ service, snippets });
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/',
    validateRequest({ body: CreateServiceBodySchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = resolveTenantId(req);
        const created = await repo.create(tenantId, req.body);

        // Run an immediate initial health probe if enabled and not PROMETHEUS_ONLY
        let service = created;
        if (created.enabled && created.probeMode !== 'PROMETHEUS_ONLY') {
          try {
            const probeOutcome = await scheduler.probeService({
              ...created,
              autoAlertEnabled: false,
            });
            service = probeOutcome.service;
          } catch {
            // Do not fail registration if the app is temporarily down during onboarding
          }
        }

        const prometheusSyncResult = await prometheusSync.syncTargets();
        const snippets = onboarding.buildSnippets(service);

        res.status(201).json({
          service,
          snippets,
          prometheusSync: prometheusSyncResult,
        });
      } catch (err) {
        next(err);
      }
    },
  );

  router.patch(
    '/:id',
    validateRequest({ params: ServiceIdParamsSchema, body: UpdateServiceBodySchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = resolveTenantId(req);
        const updated = await repo.update(req.params.id!, tenantId, req.body);
        const prometheusSyncResult = await prometheusSync.syncTargets();
        const snippets = onboarding.buildSnippets(updated);

        res.status(200).json({
          service: updated,
          snippets,
          prometheusSync: prometheusSyncResult,
        });
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/:id/probe',
    validateRequest({ params: ServiceIdParamsSchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = resolveTenantId(req);
        const service = await repo.findById(req.params.id!, tenantId);
        if (!service) {
          throw AppError.notFound(`Monitored service "${req.params.id}" not found`);
        }
        const outcome = await scheduler.probeService(service);
        res.status(200).json(outcome);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/:id/simulate-alert',
    validateRequest({ params: ServiceIdParamsSchema, body: SimulateAlertBodySchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = resolveTenantId(req);
        const service = await repo.findById(req.params.id!, tenantId);
        if (!service) {
          throw AppError.notFound(`Monitored service "${req.params.id}" not found`);
        }

        const alertName = req.body?.alertName ?? 'CustomServiceTestAlert';
        const severity = req.body?.severity ?? 'SEV1';
        const summary =
          req.body?.summary ??
          `Verification alert triggered for ${service.serviceName}`;
        const description =
          req.body?.description ??
          `Synthetic test alert for ${service.displayName} (${service.baseUrl}) to verify incident ingestion and AI investigation.`;

        const summaryResult = await webhooks.processGrafanaAlerts({
          receiver: 'opsmemory-service-verifier',
          status: 'firing',
          alerts: [
            {
              status: 'firing',
              labels: {
                alertname: alertName,
                service: service.serviceName,
                environment: service.environment,
                severity,
                source: 'manual-verification',
                tenant_id: tenantId,
              },
              annotations: {
                summary,
                description,
              },
              startsAt: new Date().toISOString(),
            },
          ],
        });

        res.status(202).json(summaryResult);
      } catch (err) {
        next(err);
      }
    },
  );

  router.delete(
    '/:id',
    validateRequest({ params: ServiceIdParamsSchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId = resolveTenantId(req);
        const existing = await repo.findById(req.params.id!, tenantId);
        if (!existing) {
          throw AppError.notFound(`Monitored service "${req.params.id}" not found`);
        }
        if (existing.isBuiltIn) {
          throw AppError.validation(
            'Built-in simulation services cannot be deleted; disable them instead.',
          );
        }

        await repo.delete(req.params.id!, tenantId);
        const prometheusSyncResult = await prometheusSync.syncTargets();

        res.status(200).json({
          deleted: true,
          id: req.params.id,
          prometheusSync: prometheusSyncResult,
        });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
