import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { ErrorCode } from '@opsmemory/shared';
import { getEnvConfig } from '../config/env';
import { checkDatabaseHealth, queryDatabase } from '../db/pool';
import { groqLlmService } from '../integrations/groq/groq.client';
import { hindsightClient } from '../integrations/hindsight/hindsight.client';
import { infrastructureProbeService } from '../services/chat/infrastructure-probe.service';
import { diagnosticsTracker } from '../telemetry/diagnostics-tracker';
import { AppError } from '../utils/app-error';

const PROCESS_STARTED_AT = new Date().toISOString();

const ALLOWED_DIAGNOSTICS_ROLES = new Set([
  'sre',
  'developer',
  'admin',
  'engineer',
  'operator',
]);

const DeveloperDiagnosticsQuerySchema = z.object({
  incidentId: z.string().trim().min(1).max(128).optional(),
  investigationId: z.string().trim().min(1).max(128).optional(),
  conversationId: z.string().trim().min(1).max(128).optional(),
  requestId: z.string().trim().min(1).max(128).optional(),
  since: z.string().datetime().optional(),
  window: z.enum(['session', '15m', '1h', 'all']).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

function resolveSinceTimestamp(query: z.infer<typeof DeveloperDiagnosticsQuerySchema>): string | undefined {
  if (query.since) {
    return query.since;
  }
  switch (query.window) {
    case 'session':
      return PROCESS_STARTED_AT;
    case '15m':
      return new Date(Date.now() - 15 * 60_000).toISOString();
    case '1h':
      return new Date(Date.now() - 60 * 60_000).toISOString();
    default:
      return undefined;
  }
}

function requireDiagnosticsAccess(req: Request, _res: Response, next: NextFunction): void {
  const tenantId = req.header('X-Tenant-Id')?.trim();
  const userId = req.header('X-User-Id')?.trim();
  const role = req.header('X-User-Role')?.trim().toLowerCase();

  if (!tenantId || !userId) {
    next(
      new AppError({
        code: ErrorCode.UNAUTHORIZED,
        statusCode: 401,
        message:
          'Developer diagnostics access requires authenticated X-Tenant-Id and X-User-Id headers',
      }),
    );
    return;
  }

  const normalizedUser = userId.toLowerCase();
  if (
    normalizedUser === 'anonymous' ||
    normalizedUser === 'guest' ||
    (role !== undefined && role.length > 0 && !ALLOWED_DIAGNOSTICS_ROLES.has(role))
  ) {
    next(
      new AppError({
        code: ErrorCode.FORBIDDEN,
        statusCode: 403,
        message: 'Developer diagnostics access is restricted to authorized SRE or developer users',
      }),
    );
    return;
  }

  next();
}

async function probeHttpEndpoint(
  name: string,
  url: string | undefined,
  healthPath: string,
): Promise<{
  name: string;
  configured: boolean;
  status: 'ok' | 'degraded' | 'down' | 'unconfigured';
  latencyMs?: number;
  message?: string;
}> {
  if (!url) {
    return {
      name,
      configured: false,
      status: 'unconfigured',
      message: 'Environment URL not configured',
    };
  }

  const started = Date.now();
  try {
    const res = await fetch(`${url.replace(/\/+$/, '')}${healthPath}`, {
      method: 'GET',
      signal: AbortSignal.timeout(4000),
    });
    const latencyMs = Date.now() - started;
    if (res.ok) {
      return { name, configured: true, status: 'ok', latencyMs };
    }
    return {
      name,
      configured: true,
      status: 'degraded',
      latencyMs,
      message: `HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      name,
      configured: true,
      status: 'down',
      latencyMs: Date.now() - started,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

async function buildSystemOverview() {
  const config = getEnvConfig();
  const [database, prometheus, loki] = await Promise.all([
    checkDatabaseHealth(),
    probeHttpEndpoint('prometheus', config.PROMETHEUS_URL, '/-/ready'),
    probeHttpEndpoint('loki', config.LOKI_URL, '/ready'),
  ]);

  const groqConfigured = groqLlmService.isConfigured();
  const hindsightConfigured = hindsightClient.isConfigured();

  const failedStepsRes = await queryDatabase<{
    id: string;
    investigation_id: string;
    step_type: string;
    status: string;
    error_message: string | null;
    created_at: Date;
  }>(
    `
      SELECT id, investigation_id, step_type, status, error_message, created_at
      FROM investigation_steps
      WHERE status IN ('FAILED', 'DEGRADED')
      ORDER BY created_at DESC
      LIMIT 20
    `,
  ).catch(() => ({ rows: [] }));

  const failedInvestigationsRes = await queryDatabase<{
    id: string;
    incident_id: string;
    status: string;
    degraded_stages: string[];
    failure_messages: string[];
    created_at: Date;
  }>(
    `
      SELECT id, incident_id, status, degraded_stages, failure_messages, created_at
      FROM investigations
      WHERE status = 'FAILED' OR jsonb_array_length(degraded_stages) > 0
      ORDER BY created_at DESC
      LIMIT 20
    `,
  ).catch(() => ({ rows: [] }));

  return {
    timestamp: new Date().toISOString(),
    backend: {
      status: 'ok',
      service: config.SERVICE_NAME,
      version: config.SERVICE_VERSION,
      environment: config.NODE_ENV,
      uptimeSeconds: Math.floor(process.uptime()),
      startedAt: PROCESS_STARTED_AT,
    },
    connectivity: {
      database: {
        name: 'postgresql',
        configured: true,
        status: database.status,
        latencyMs: database.latencyMs,
        message: database.message,
      },
      prometheus,
      loki,
      hindsight: {
        name: 'hindsight',
        configured: hindsightConfigured,
        status: hindsightConfigured ? 'ok' : 'unconfigured',
        message: hindsightConfigured
          ? 'Client configured'
          : 'HINDSIGHT_API_URL not set',
      },
      groq: {
        name: 'groq',
        configured: groqConfigured,
        status: groqConfigured ? 'ok' : 'unconfigured',
        model: config.GROQ_MODEL,
        message: groqConfigured
          ? `Configured (${config.GROQ_MODEL})`
          : 'GROQ_API_KEY not set',
      },
    },
    configuration: {
      nodeEnv: config.NODE_ENV,
      logLevel: config.LOG_LEVEL,
      defaultTenantId: config.DEFAULT_TENANT_ID,
      groqModel: config.GROQ_MODEL,
      hasGroqApiKey: groqConfigured,
      hasHindsightApiUrl: Boolean(config.HINDSIGHT_API_URL),
      hasHindsightApiKey: Boolean(config.HINDSIGHT_API_KEY),
      hasPrometheusUrl: Boolean(config.PROMETHEUS_URL),
      hasLokiUrl: Boolean(config.LOKI_URL),
      hasGrafanaUrl: Boolean(config.GRAFANA_URL),
    },
    recentErrors: failedStepsRes.rows.map((r) => ({
      id: r.id,
      investigationId: r.investigation_id,
      stepType: r.step_type,
      status: r.status,
      errorMessage: r.error_message,
      createdAt: r.created_at.toISOString(),
    })),
    failedInvestigations: failedInvestigationsRes.rows.map((r) => ({
      id: r.id,
      incidentId: r.incident_id,
      status: r.status,
      degradedStages: r.degraded_stages ?? [],
      failureMessages: r.failure_messages ?? [],
      createdAt: r.created_at.toISOString(),
    })),
  };
}

export function createDiagnosticsRouter(): Router {
  const router = Router();

  router.get('/services', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const snapshot = await infrastructureProbeService.getLiveInfrastructureState();
      res.status(200).json(snapshot);
    } catch (err) {
      next(err);
    }
  });

  router.get('/system', requireDiagnosticsAccess, async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const overview = await buildSystemOverview();
      res.status(200).json(overview);
    } catch (err) {
      next(err);
    }
  });

  router.get('/developer', requireDiagnosticsAccess, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = DeveloperDiagnosticsQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw AppError.validation(
          'Invalid developer diagnostics search parameters',
          parsed.error.issues,
        );
      }

      const effectiveSince = resolveSinceTimestamp(parsed.data);
      const effectiveFilter = {
        ...parsed.data,
        ...(effectiveSince ? { since: effectiveSince } : {}),
      };
      const hasCorrelationOrTimeFilter = Boolean(
        effectiveFilter.incidentId ||
          effectiveFilter.investigationId ||
          effectiveFilter.conversationId ||
          effectiveFilter.requestId ||
          effectiveFilter.since,
      );

      const [overview, developerSnapshot] = await Promise.all([
        buildSystemOverview(),
        diagnosticsTracker.getDeveloperSnapshot(effectiveFilter),
      ]);

      res.status(200).json({
        timestamp: overview.timestamp,
        backend: overview.backend,
        connectivity: overview.connectivity,
        configuration: overview.configuration,
        filter: effectiveFilter,
        ...developerSnapshot,
        failedInvestigations:
          developerSnapshot.failedInvestigations.length > 0 || hasCorrelationOrTimeFilter
            ? developerSnapshot.failedInvestigations
            : overview.failedInvestigations.map((item) => ({
                ...item,
                failingStage: item.degradedStages[0] ?? null,
                failingErrorCode: null,
                durationMs: null,
              })),
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
