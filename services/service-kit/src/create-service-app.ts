import { randomUUID } from 'crypto';
import express, { Express, NextFunction, Request, Response, Router } from 'express';
import { DbPoolExhaustedError, SimulatedDbPool } from './db-pool';
import { FaultController, FaultTypeSchema, InjectFaultSchema } from './fault-injector';
import { ServiceLogger, runWithServiceContext } from './logger';
import { ServiceMetrics } from './metrics';

export interface MicroserviceContext {
  serviceName: string;
  logger: ServiceLogger;
  metrics: ServiceMetrics;
  dbPool: SimulatedDbPool;
  faults: FaultController;
}

export interface MicroserviceOptions {
  serviceName: string;
  maxDbConnections?: number;
  memoryBudgetMb?: number;
  naturalChaosEnabled?: boolean;
  mountRoutes: (router: Router, ctx: MicroserviceContext) => void;
}

export function createMicroserviceApp(options: MicroserviceOptions): {
  app: Express;
  ctx: MicroserviceContext;
} {
  const logger = new ServiceLogger(options.serviceName);
  const metrics = new ServiceMetrics(options.serviceName, options.memoryBudgetMb ?? 512);
  const dbPool = new SimulatedDbPool(
    options.serviceName,
    options.maxDbConnections ?? 10,
    metrics,
  );
  const faults = new FaultController(options.serviceName, logger, metrics, dbPool);

  metrics.startResourceSampling(2000);
  if (options.naturalChaosEnabled) {
    faults.startNaturalChaos();
  }

  const ctx: MicroserviceContext = {
    serviceName: options.serviceName,
    logger,
    metrics,
    dbPool,
    faults,
  };

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '512kb' }));

  // Request ID & async context binding
  app.use((req: Request, res: Response, next: NextFunction) => {
    const incomingId = req.header('x-request-id');
    const requestId = incomingId && incomingId.trim() ? incomingId.trim() : randomUUID();
    res.setHeader('X-Request-Id', requestId);
    runWithServiceContext({ requestId }, () => next());
  });

  // Prometheus HTTP instrumentation + structured access logs (skip /metrics noise on error injection)
  app.use((req: Request, res: Response, next: NextFunction) => {
    const startedAt = process.hrtime.bigint();
    res.on('finish', () => {
      const durationSec = Number(process.hrtime.bigint() - startedAt) / 1_000_000_000;
      const route = req.route?.path ? `${req.baseUrl}${String(req.route.path)}` : req.path;
      const labels = {
        service: options.serviceName,
        method: req.method,
        route,
        status_code: String(res.statusCode),
      };

      metrics.httpRequestsTotal.inc(labels);
      metrics.httpRequestDurationSeconds.observe(labels, durationSec);
      if (res.statusCode >= 500) {
        metrics.httpErrorsTotal.inc(labels);
      }

      if (req.path !== '/metrics') {
        const logFn = res.statusCode >= 500 ? logger.error.bind(logger) : logger.info.bind(logger);
        logFn('HTTP request handled', {
          method: req.method,
          path: req.originalUrl,
          statusCode: res.statusCode,
          durationMs: Math.round(durationSec * 100000) / 100,
        });
      }
    });
    next();
  });

  // Health & Prometheus metrics endpoints
  app.get('/health', (_req: Request, res: Response) => {
    const unavailableFault = faults.getFault('unavailable');
    const dbStats = dbPool.getStats();
    const healthy = !unavailableFault && !dbStats.exhausted;

    metrics.serviceAvailability.set({ service: options.serviceName }, healthy ? 1 : 0);

    res.status(healthy ? 200 : 503).json({
      status: healthy ? 'ok' : 'degraded',
      service: options.serviceName,
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.floor(process.uptime()),
      dbPool: dbStats,
      activeFaults: faults.getActiveFaults(),
    });
  });

  app.get('/metrics', async (_req: Request, res: Response) => {
    res.setHeader('Content-Type', metrics.registry.contentType);
    res.status(200).send(await metrics.registry.metrics());
  });

  // Repeatable fault injection endpoints
  app.get('/faults', (_req: Request, res: Response) => {
    res.json({
      service: options.serviceName,
      activeFaults: faults.getActiveFaults(),
    });
  });

  app.post('/faults/inject', (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = InjectFaultSchema.parse(req.body);
      const fault = faults.inject(parsed);
      res.status(201).json({ service: options.serviceName, fault });
    } catch (err) {
      next(err);
    }
  });

  app.post('/faults/reset', (req: Request, res: Response, next: NextFunction) => {
    try {
      const rawType = req.body?.type;
      const type = rawType !== undefined ? FaultTypeSchema.parse(rawType) : undefined;
      faults.reset(type);
      res.json({ service: options.serviceName, activeFaults: faults.getActiveFaults() });
    } catch (err) {
      next(err);
    }
  });

  // Apply latency & HTTP 500 error faults only to business routes (not /health, /metrics, /faults)
  const businessRouter = Router();
  businessRouter.use(async (_req: Request, _res: Response, next: NextFunction) => {
    try {
      const unavailableFault = faults.getFault('unavailable');
      if (unavailableFault) {
        return next(new Error(`Service ${options.serviceName} is marked unavailable`));
      }

      const latencyFault = faults.getFault('latency');
      if (latencyFault) {
        await new Promise((resolve) => setTimeout(resolve, latencyFault.latencyMs));
      }

      const errorFault = faults.getFault('error_rate');
      if (errorFault && Math.random() < errorFault.errorProbability) {
        return next(
          new Error(`Simulated HTTP 500 internal failure in ${options.serviceName}`),
        );
      }

      next();
    } catch (err) {
      next(err);
    }
  });

  options.mountRoutes(businessRouter, ctx);
  app.use('/', businessRouter);

  // Centralized error handler
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof DbPoolExhaustedError) {
      logger.error('Database connection pool exhausted', {
        path: req.originalUrl,
        error: err,
      });
      res.status(503).json({
        error: 'SERVICE_UNAVAILABLE',
        message: err.message,
        service: options.serviceName,
      });
      return;
    }

    if (err && typeof err === 'object' && 'issues' in err) {
      res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'Invalid request payload',
        details: (err as { issues: unknown }).issues,
      });
      return;
    }

    const statusCode =
      err && typeof err === 'object' && 'statusCode' in err && typeof err.statusCode === 'number'
        ? err.statusCode
        : 500;

    logger.error('Unhandled microservice error', {
      path: req.originalUrl,
      statusCode,
      error: err,
    });

    res.status(statusCode).json({
      error: statusCode >= 500 ? 'INTERNAL_ERROR' : 'REQUEST_ERROR',
      message: err instanceof Error ? err.message : 'Unexpected service error',
      service: options.serviceName,
    });
  });

  return { app, ctx };
}
