import {
  HealthCheckResponse,
  LivenessResponse,
  ReadinessResponse,
} from '@opsmemory/shared';
import { getEnvConfig } from '../config/env';
import { checkDatabaseHealth } from '../db/pool';
import { getRequestContext } from '../utils/request-context';

export class HealthService {
  getLiveness(): LivenessResponse {
    const config = getEnvConfig();
    const requestId = getRequestContext()?.requestId ?? 'unknown';

    return {
      status: 'ok',
      service: config.SERVICE_NAME,
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.floor(process.uptime()),
      requestId,
    };
  }

  async getReadiness(): Promise<{ ready: boolean; payload: ReadinessResponse }> {
    const config = getEnvConfig();
    const requestId = getRequestContext()?.requestId ?? 'unknown';
    const database = await checkDatabaseHealth();
    const ready = database.status === 'ok';

    return {
      ready,
      payload: {
        status: ready ? 'ready' : 'not_ready',
        service: config.SERVICE_NAME,
        timestamp: new Date().toISOString(),
        requestId,
        checks: {
          database,
        },
      },
    };
  }

  async getOverallHealth(): Promise<{ healthy: boolean; payload: HealthCheckResponse }> {
    const config = getEnvConfig();
    const requestId = getRequestContext()?.requestId ?? 'unknown';
    const database = await checkDatabaseHealth();
    const healthy = database.status === 'ok';

    return {
      healthy,
      payload: {
        status: healthy ? 'ok' : 'degraded',
        service: config.SERVICE_NAME,
        version: config.SERVICE_VERSION,
        environment: config.NODE_ENV,
        timestamp: new Date().toISOString(),
        uptimeSeconds: Math.floor(process.uptime()),
        requestId,
        checks: {
          database,
        },
      },
    };
  }
}

export const healthService = new HealthService();
