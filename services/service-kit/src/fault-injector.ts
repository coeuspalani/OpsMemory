import { z } from 'zod';
import { SimulatedDbPool } from './db-pool';
import { ServiceLogger } from './logger';
import { ServiceMetrics } from './metrics';

export const FaultTypeSchema = z.enum([
  'cpu_spike',
  'error_rate',
  'db_exhaustion',
  'latency',
  'downstream_failure',
  'unavailable',
]);

export type FaultType = z.infer<typeof FaultTypeSchema>;

export const InjectFaultSchema = z.object({
  type: FaultTypeSchema,
  durationMs: z.coerce.number().int().min(1000).max(600_000).default(60_000),
  errorProbability: z.coerce.number().min(0).max(1).default(0.8),
  latencyMs: z.coerce.number().int().min(50).max(30_000).default(2500),
  cpuIntensity: z.coerce.number().min(0.1).max(0.95).default(0.88),
});

export type InjectFaultInput = z.infer<typeof InjectFaultSchema>;

export interface ActiveFault {
  type: FaultType;
  startedAt: number;
  expiresAt: number;
  errorProbability: number;
  latencyMs: number;
  cpuIntensity: number;
}

export class FaultController {
  private readonly activeFaults = new Map<FaultType, ActiveFault>();
  private cpuBurnRunning = false;
  private naturalChaosTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly serviceName: string,
    private readonly logger: ServiceLogger,
    private readonly metrics: ServiceMetrics,
    private readonly dbPool: SimulatedDbPool,
  ) {}

  inject(input: InjectFaultInput): ActiveFault {
    const now = Date.now();
    const fault: ActiveFault = {
      type: input.type,
      startedAt: now,
      expiresAt: now + input.durationMs,
      errorProbability: input.errorProbability,
      latencyMs: input.latencyMs,
      cpuIntensity: input.cpuIntensity,
    };

    this.activeFaults.set(input.type, fault);

    if (input.type === 'db_exhaustion') {
      this.dbPool.setForcedExhausted(true);
    }
    if (input.type === 'unavailable') {
      this.metrics.serviceAvailability.set({ service: this.serviceName }, 0);
    }
    if (input.type === 'cpu_spike' && !this.cpuBurnRunning) {
      void this.runCpuBurnLoop();
    }

    this.logger.warn('Fault injected into microservice', {
      faultType: fault.type,
      durationMs: input.durationMs,
      expiresAt: new Date(fault.expiresAt).toISOString(),
    });

    return fault;
  }

  reset(type?: FaultType): void {
    if (type) {
      this.activeFaults.delete(type);
      if (type === 'db_exhaustion') {
        this.dbPool.setForcedExhausted(false);
      }
      if (type === 'unavailable') {
        this.metrics.serviceAvailability.set({ service: this.serviceName }, 1);
      }
    } else {
      this.activeFaults.clear();
      this.dbPool.setForcedExhausted(false);
      this.metrics.serviceAvailability.set({ service: this.serviceName }, 1);
    }

    this.logger.info('Fault simulation reset', { faultType: type ?? 'all' });
  }

  getActiveFaults(): ActiveFault[] {
    this.pruneExpired();
    return Array.from(this.activeFaults.values());
  }

  getFault(type: FaultType): ActiveFault | undefined {
    this.pruneExpired();
    return this.activeFaults.get(type);
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [type, fault] of this.activeFaults.entries()) {
      if (now >= fault.expiresAt) {
        this.activeFaults.delete(type);
        if (type === 'db_exhaustion') {
          this.dbPool.setForcedExhausted(false);
        }
        if (type === 'unavailable') {
          this.metrics.serviceAvailability.set({ service: this.serviceName }, 1);
        }
        this.logger.info('Injected fault expired automatically', { faultType: type });
      }
    }
  }

  /**
   * Generates high CPU utilization in 90ms slices with brief event-loop yields so
   * /metrics and /health remain responsive to Prometheus scrapes.
   */
  private async runCpuBurnLoop(): Promise<void> {
    this.cpuBurnRunning = true;
    try {
      while (true) {
        const fault = this.getFault('cpu_spike');
        if (!fault) {
          break;
        }
        const cycleMs = 100;
        const burnMs = Math.max(10, Math.floor(cycleMs * fault.cpuIntensity));
        const idleMs = Math.max(5, cycleMs - burnMs);

        const endBurn = Date.now() + burnMs;
        let acc = 0;
        while (Date.now() < endBurn) {
          acc += Math.sqrt(Math.random() * 10_000);
        }
        if (acc < 0) {
          this.logger.info('cpu burn checksum', { acc });
        }

        await new Promise((resolve) => setTimeout(resolve, idleMs));
      }
    } finally {
      this.cpuBurnRunning = false;
    }
  }

  /**
   * Optional background natural chaos mode so failures can also occur organically
   * when NATURAL_CHAOS_ENABLED=true.
   */
  startNaturalChaos(intervalMs = 90_000): void {
    if (this.naturalChaosTimer) {
      return;
    }
    const candidates: FaultType[] = ['latency', 'error_rate', 'cpu_spike', 'db_exhaustion'];
    this.naturalChaosTimer = setInterval(() => {
      if (Math.random() < 0.25 && this.getActiveFaults().length === 0) {
        const chosen = candidates[Math.floor(Math.random() * candidates.length)] ?? 'latency';
        this.inject({
          type: chosen,
          durationMs: 25_000,
          errorProbability: 0.45,
          latencyMs: 1800,
          cpuIntensity: 0.85,
        });
      }
    }, intervalMs);
    this.naturalChaosTimer.unref();
  }

  stopNaturalChaos(): void {
    if (this.naturalChaosTimer) {
      clearInterval(this.naturalChaosTimer);
      this.naturalChaosTimer = null;
    }
  }
}
