import { ServiceMetrics } from './metrics';

export class DbPoolExhaustedError extends Error {
  constructor(serviceName: string, maxConnections: number) {
    super(
      `Database connection pool exhausted for ${serviceName}: all ${maxConnections} connections are in use`,
    );
    this.name = 'DbPoolExhaustedError';
  }
}

/**
 * Bounded database connection pool simulator that mirrors realistic pool saturation
 * and updates Prometheus connection gauges on every acquisition/release.
 */
export class SimulatedDbPool {
  private activeCount = 0;
  private forcedExhausted = false;

  constructor(
    private readonly serviceName: string,
    private readonly maxConnections: number,
    private readonly metrics: ServiceMetrics,
  ) {
    this.syncMetrics();
  }

  setForcedExhausted(exhausted: boolean): void {
    this.forcedExhausted = exhausted;
    this.syncMetrics();
  }

  isExhausted(): boolean {
    return this.forcedExhausted || this.activeCount >= this.maxConnections;
  }

  getStats(): { active: number; max: number; utilizationRatio: number; exhausted: boolean } {
    const active = this.forcedExhausted ? this.maxConnections : this.activeCount;
    return {
      active,
      max: this.maxConnections,
      utilizationRatio: this.maxConnections > 0 ? active / this.maxConnections : 0,
      exhausted: this.isExhausted(),
    };
  }

  private syncMetrics(): void {
    const active = this.forcedExhausted ? this.maxConnections : this.activeCount;
    this.metrics.setDbPoolMetrics(active, this.maxConnections);
  }

  async withConnection<T>(fn: () => Promise<T>, simulatedQueryMs = 12): Promise<T> {
    if (this.forcedExhausted || this.activeCount >= this.maxConnections) {
      this.syncMetrics();
      throw new DbPoolExhaustedError(this.serviceName, this.maxConnections);
    }

    this.activeCount += 1;
    this.syncMetrics();
    try {
      if (simulatedQueryMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, simulatedQueryMs));
      }
      return await fn();
    } finally {
      this.activeCount = Math.max(0, this.activeCount - 1);
      this.syncMetrics();
    }
  }
}
