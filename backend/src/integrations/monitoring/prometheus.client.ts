import { z } from 'zod';
import { getEnvConfig } from '../../config/env';
import { AppError } from '../../utils/app-error';
import { logger } from '../../utils/logger';
import { withRetry, withTimeout } from '../../utils/resilience';
import { diagnosticsTracker } from '../../telemetry/diagnostics-tracker';

const PrometheusSampleSchema = z.tuple([z.number(), z.string()]);

const PrometheusMatrixSeriesSchema = z.object({
  metric: z.record(z.string()).default({}),
  values: z.array(PrometheusSampleSchema).default([]),
});

const PrometheusVectorSeriesSchema = z.object({
  metric: z.record(z.string()).default({}),
  value: PrometheusSampleSchema.optional(),
});

const PrometheusApiResponseSchema = z.object({
  status: z.enum(['success', 'error']),
  error: z.string().optional(),
  errorType: z.string().optional(),
  data: z
    .object({
      resultType: z.enum(['matrix', 'vector', 'scalar', 'string']),
      result: z.array(z.union([PrometheusMatrixSeriesSchema, PrometheusVectorSeriesSchema])),
    })
    .optional(),
});

export interface PrometheusSamplePoint {
  timestampIso: string;
  value: number;
}

export interface PrometheusRangeResult {
  query: string;
  samples: PrometheusSamplePoint[];
}

export interface HttpFetchLike {
  (url: string, init?: RequestInit): Promise<Response>;
}

export class PrometheusClient {
  private readonly customBaseUrl?: string;
  private readonly fetchImpl: HttpFetchLike;

  constructor(options: { baseUrl?: string; fetchImpl?: HttpFetchLike } = {}) {
    this.customBaseUrl = options.baseUrl;
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  }

  private getBaseUrl(): string {
    const baseUrl = this.customBaseUrl ?? getEnvConfig().PROMETHEUS_URL;
    if (!baseUrl) {
      throw AppError.serviceUnavailable(
        'Prometheus URL is not configured (PROMETHEUS_URL missing)',
      );
    }
    return baseUrl.replace(/\/+$/, '');
  }

  async queryRange(params: {
    query: string;
    startIso: string;
    endIso: string;
    stepSeconds: number;
  }): Promise<PrometheusRangeResult> {
    const config = getEnvConfig();
    let attempts = 1;

    return diagnosticsTracker.trackExternalApiCall(
      {
        provider: 'prometheus',
        operation: 'prometheus.query_range',
        getAttemptCount: () => attempts,
      },
      async () => {
        const baseUrl = this.getBaseUrl();

        const url = new URL(`${baseUrl}/api/v1/query_range`);
        url.searchParams.set('query', params.query);
        url.searchParams.set('start', params.startIso);
        url.searchParams.set('end', params.endIso);
        url.searchParams.set('step', `${params.stepSeconds}s`);

        const response = await withRetry(
          (attempt) => {
            attempts = attempt;
            return withTimeout(
              async () => {
                const res = await this.fetchImpl(url.toString(), {
                  method: 'GET',
                  headers: { Accept: 'application/json' },
                });
                if (res.status >= 500) {
                  throw AppError.serviceUnavailable(
                    `Prometheus returned HTTP ${res.status} for query_range`,
                  );
                }
                if (!res.ok) {
                  const bodyText = await res.text();
                  throw new AppError({
                    code: AppError.internal().code,
                    statusCode: res.status,
                    message: `Prometheus HTTP ${res.status}: ${bodyText || res.statusText}`,
                  });
                }
                return (await res.json()) as unknown;
              },
              config.MONITORING_TIMEOUT_MS,
              'prometheus.query_range',
            );
          },
          {
            maxAttempts: 2,
            baseDelayMs: 150,
            operationName: 'prometheus.query_range',
            shouldRetry: (err) => !(err instanceof AppError && err.statusCode < 500),
          },
        );

    const parsed = PrometheusApiResponseSchema.safeParse(response);
    if (!parsed.success) {
      logger.error('Malformed Prometheus API response', {
        query: params.query,
        issues: parsed.error.issues,
      });
      throw AppError.internal('Malformed Prometheus API response');
    }

    if (parsed.data.status !== 'success' || !parsed.data.data) {
      throw AppError.serviceUnavailable(
        `Prometheus query failed: ${parsed.data.error ?? 'unknown Prometheus error'}`,
      );
    }

    const samples: PrometheusSamplePoint[] = [];
    for (const series of parsed.data.data.result) {
      if ('values' in series && Array.isArray(series.values)) {
        for (const [tsSec, valStr] of series.values) {
          const numeric = Number(valStr);
          if (Number.isFinite(numeric)) {
            samples.push({
              timestampIso: new Date(tsSec * 1000).toISOString(),
              value: numeric,
            });
          }
        }
      } else if ('value' in series && series.value) {
        const [tsSec, valStr] = series.value;
        const numeric = Number(valStr);
        if (Number.isFinite(numeric)) {
          samples.push({
            timestampIso: new Date(tsSec * 1000).toISOString(),
            value: numeric,
          });
        }
      }
    }

    samples.sort((a, b) => a.timestampIso.localeCompare(b.timestampIso));
        return {
          query: params.query,
          samples,
        };
      },
    );
  }
}

export const prometheusClient = new PrometheusClient();
