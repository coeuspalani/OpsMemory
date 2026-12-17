export type HealthStatus = 'ok' | 'degraded' | 'down';

export interface ComponentHealth {
  name: string;
  status: HealthStatus;
  latencyMs?: number;
  message?: string;
}

export interface HealthCheckResponse {
  status: HealthStatus;
  service: string;
  version: string;
  environment: string;
  timestamp: string;
  uptimeSeconds: number;
  requestId: string;
  checks: {
    database: ComponentHealth;
  };
}

export interface LivenessResponse {
  status: 'ok';
  service: string;
  timestamp: string;
  uptimeSeconds: number;
  requestId: string;
}

export interface ReadinessResponse {
  status: 'ready' | 'not_ready';
  service: string;
  timestamp: string;
  requestId: string;
  checks: {
    database: ComponentHealth;
  };
}
