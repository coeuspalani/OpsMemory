import http from 'http';
import { createApp } from './app';
import { getEnvConfig } from './config/env';
import { checkDatabaseHealth, closeDatabasePool } from './db/pool';
import { prometheusTargetSyncService } from './services/monitoring/prometheus-target-sync.service';
import { serviceMonitorScheduler } from './services/monitoring/service-monitor-scheduler';
import { logger } from './utils/logger';

let server: http.Server | null = null;
let isShuttingDown = false;

async function shutdown(signal: string, exitCode = 0): Promise<void> {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;

  logger.info('Graceful shutdown initiated', { signal });

  try {
    serviceMonitorScheduler.stop();
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server?.close((err) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
      });
      logger.info('HTTP server closed');
    }

    await closeDatabasePool();
    process.exit(exitCode);
  } catch (err) {
    logger.error('Error during graceful shutdown', { error: err });
    process.exit(1);
  }
}

async function bootstrap(): Promise<void> {
  const config = getEnvConfig();
  const app = createApp();

  // Verify database connectivity on startup without crashing on transient startup delay,
  // while logging structured diagnostic status.
  const dbHealth = await checkDatabaseHealth();
  if (dbHealth.status !== 'ok') {
    logger.warn('PostgreSQL is not reachable at startup; readiness probe will report not_ready', {
      database: dbHealth,
    });
  } else {
    logger.info('PostgreSQL connection verified', { latencyMs: dbHealth.latencyMs });
  }

  server = app.listen(config.PORT, () => {
    logger.info('OpsMemory backend listening', {
      port: config.PORT,
      environment: config.NODE_ENV,
      version: config.SERVICE_VERSION,
    });
  });

  server.requestTimeout = 30_000;
  server.headersTimeout = 35_000;

  // Sync dynamic Prometheus targets and start active HTTP health probing best-effort
  prometheusTargetSyncService.syncTargets().catch((err) => {
    logger.warn('Initial Prometheus target sync skipped or failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  });
  serviceMonitorScheduler.start();
}

process.on('SIGTERM', () => {
  void shutdown('SIGTERM', 0);
});

process.on('SIGINT', () => {
  void shutdown('SIGINT', 0);
});

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection', { error: reason });
  void shutdown('unhandledRejection', 1);
});

process.on('uncaughtException', (err) => {
  logger.error('Uncaught exception', { error: err });
  void shutdown('uncaughtException', 1);
});

void bootstrap();
