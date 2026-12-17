import client from 'prom-client';

export class ServiceMetrics {
  public readonly registry: client.Registry;
  public readonly httpRequestsTotal: client.Counter<'service' | 'method' | 'route' | 'status_code'>;
  public readonly httpErrorsTotal: client.Counter<'service' | 'method' | 'route' | 'status_code'>;
  public readonly httpRequestDurationSeconds: client.Histogram<
    'service' | 'method' | 'route' | 'status_code'
  >;
  public readonly cpuUtilizationPercent: client.Gauge<'service'>;
  public readonly memoryUtilizationPercent: client.Gauge<'service'>;
  public readonly dbConnectionsActive: client.Gauge<'service'>;
  public readonly dbConnectionsMax: client.Gauge<'service'>;
  public readonly dbConnectionUtilizationRatio: client.Gauge<'service'>;
  public readonly serviceAvailability: client.Gauge<'service'>;

  private samplerTimer: NodeJS.Timeout | null = null;
  private lastCpuUsage = process.cpuUsage();
  private lastHrTime = process.hrtime.bigint();

  constructor(
    public readonly serviceName: string,
    private readonly memoryBudgetMb: number = 512,
  ) {
    this.registry = new client.Registry();
    this.registry.setDefaultLabels({ service: serviceName });

    client.collectDefaultMetrics({
      register: this.registry,
      prefix: 'nodejs_',
    });

    this.httpRequestsTotal = new client.Counter({
      name: 'http_requests_total',
      help: 'Total number of HTTP requests handled',
      labelNames: ['service', 'method', 'route', 'status_code'],
      registers: [this.registry],
    });

    this.httpErrorsTotal = new client.Counter({
      name: 'http_errors_total',
      help: 'Total number of HTTP 5xx error responses',
      labelNames: ['service', 'method', 'route', 'status_code'],
      registers: [this.registry],
    });

    this.httpRequestDurationSeconds = new client.Histogram({
      name: 'http_request_duration_seconds',
      help: 'HTTP request latency in seconds',
      labelNames: ['service', 'method', 'route', 'status_code'],
      buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
      registers: [this.registry],
    });

    this.cpuUtilizationPercent = new client.Gauge({
      name: 'process_cpu_utilization_percent',
      help: 'Process CPU utilization percentage (0-100+)',
      labelNames: ['service'],
      registers: [this.registry],
    });

    this.memoryUtilizationPercent = new client.Gauge({
      name: 'process_memory_utilization_percent',
      help: 'Process RSS memory utilization percentage against configured budget',
      labelNames: ['service'],
      registers: [this.registry],
    });

    this.dbConnectionsActive = new client.Gauge({
      name: 'db_connections_active',
      help: 'Active database connections in pool',
      labelNames: ['service'],
      registers: [this.registry],
    });

    this.dbConnectionsMax = new client.Gauge({
      name: 'db_connections_max',
      help: 'Maximum configured database connections in pool',
      labelNames: ['service'],
      registers: [this.registry],
    });

    this.dbConnectionUtilizationRatio = new client.Gauge({
      name: 'db_connection_utilization_ratio',
      help: 'Ratio of active to max database connections (0.0 to 1.0)',
      labelNames: ['service'],
      registers: [this.registry],
    });

    this.serviceAvailability = new client.Gauge({
      name: 'service_availability',
      help: 'Service availability status (1 = healthy, 0 = unavailable)',
      labelNames: ['service'],
      registers: [this.registry],
    });

    this.serviceAvailability.set({ service: serviceName }, 1);
    this.sampleResourceMetrics();
  }

  startResourceSampling(intervalMs = 2000): void {
    if (this.samplerTimer) {
      return;
    }
    this.samplerTimer = setInterval(() => {
      this.sampleResourceMetrics();
    }, intervalMs);
    this.samplerTimer.unref();
  }

  stopResourceSampling(): void {
    if (this.samplerTimer) {
      clearInterval(this.samplerTimer);
      this.samplerTimer = null;
    }
  }

  sampleResourceMetrics(): void {
    const nowHr = process.hrtime.bigint();
    const elapsedMicros = Number(nowHr - this.lastHrTime) / 1000;
    const cpuDelta = process.cpuUsage(this.lastCpuUsage);
    this.lastCpuUsage = process.cpuUsage();
    this.lastHrTime = nowHr;

    if (elapsedMicros > 0) {
      const usedMicros = cpuDelta.user + cpuDelta.system;
      const pct = Math.min(100, Math.round((usedMicros / elapsedMicros) * 10000) / 100);
      this.cpuUtilizationPercent.set({ service: this.serviceName }, pct);
    }

    const rssMb = process.memoryUsage().rss / (1024 * 1024);
    const memPct = Math.min(100, Math.round((rssMb / this.memoryBudgetMb) * 10000) / 100);
    this.memoryUtilizationPercent.set({ service: this.serviceName }, memPct);
  }

  setDbPoolMetrics(active: number, max: number): void {
    this.dbConnectionsActive.set({ service: this.serviceName }, active);
    this.dbConnectionsMax.set({ service: this.serviceName }, max);
    this.dbConnectionUtilizationRatio.set(
      { service: this.serviceName },
      max > 0 ? Math.min(1, active / max) : 0,
    );
  }
}
