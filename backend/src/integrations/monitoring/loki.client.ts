import { z } from 'zod';
import { DiagnosticLogEntry } from '@opsmemory/shared';
import { getEnvConfig } from '../../config/env';
import { AppError } from '../../utils/app-error';
import { logger } from '../../utils/logger';
import { withRetry, withTimeout } from '../../utils/resilience';
import { diagnosticsTracker } from '../../telemetry/diagnostics-tracker';
import { HttpFetchLike } from './prometheus.client';

const LokiStreamSchema = z.object({
  stream: z.record(z.string()).default({}),
  values: z.array(z.tuple([z.string(), z.string()])).default([]),
});

const LokiQueryRangeResponseSchema = z.object({
  status: z.enum(['success', 'error']),
  error: z.string().optional(),
  data: z
    .object({
      resultType: z.string(),
      result: z.array(LokiStreamSchema).default([]),
    })
    .optional(),
});

function isoToNanoseconds(iso: string): string {
  const ms = Date.parse(iso);
  const safeMs = Number.isNaN(ms) ? Date.now() : ms;
  return (BigInt(safeMs) * 1_000_000n).toString();
}

function nanosecondsToIso(nsString: string): string {
  try {
    const ms = Number(BigInt(nsString) / 1_000_000n);
    return new Date(ms).toISOString();
  } catch {
    return new Date().toISOString();
  }
}

function parseLokiLine(
  timestampIso: string,
  line: string,
  streamLabels: Record<string, string>,
  fallbackService: string,
): DiagnosticLogEntry {
  const defaultService = streamLabels.service || streamLabels.container || fallbackService;
  const defaultLevel = streamLabels.level || 'info';

  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    const message =
      typeof parsed.message === 'string'
        ? parsed.message
        : typeof parsed.msg === 'string'
          ? parsed.msg
          : line;

    const errMessage =
      parsed.error &&
      typeof parsed.error === 'object' &&
      'message' in parsed.error &&
      typeof parsed.error.message === 'string'
        ? parsed.error.message
        : undefined;

    const combinedMessage = errMessage ? `${message}: ${errMessage}` : message;

    return {
      timestamp: typeof parsed.timestamp === 'string' ? parsed.timestamp : timestampIso,
      level: typeof parsed.level === 'string' ? parsed.level : defaultLevel,
      service: typeof parsed.service === 'string' ? parsed.service : defaultService,
      requestId: typeof parsed.requestId === 'string' ? parsed.requestId : undefined,
      downstreamService:
        typeof parsed.downstreamService === 'string' ? parsed.downstreamService : undefined,
      message: combinedMessage,
      raw: line,
    };
  } catch {
    return {
      timestamp: timestampIso,
      level: defaultLevel,
      service: defaultService,
      message: line,
      raw: line,
    };
  }
}

export class LokiClient {
  private readonly customBaseUrl?: string;
  private readonly fetchImpl: HttpFetchLike;

  constructor(options: { baseUrl?: string; fetchImpl?: HttpFetchLike } = {}) {
    this.customBaseUrl = options.baseUrl;
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  }

  private getBaseUrl(): string {
    const baseUrl = this.customBaseUrl ?? getEnvConfig().LOKI_URL;
    if (!baseUrl) {
      throw AppError.serviceUnavailable('Loki URL is not configured (LOKI_URL missing)');
    }
    return baseUrl.replace(/\/+$/, '');
  }

  async queryRange(params: {
    query: string;
    startIso: string;
    endIso: string;
    limit?: number;
    serviceFallback: string;
  }): Promise<DiagnosticLogEntry[]> {
    const config = getEnvConfig();
    let attempts = 1;

    return diagnosticsTracker.trackExternalApiCall(
      {
        provider: 'loki',
        operation: 'loki.query_range',
        getAttemptCount: () => attempts,
      },
      async () => {
        const baseUrl = this.getBaseUrl();

        const url = new URL(`${baseUrl}/loki/api/v1/query_range`);
        url.searchParams.set('query', params.query);
        url.searchParams.set('start', isoToNanoseconds(params.startIso));
        url.searchParams.set('end', isoToNanoseconds(params.endIso));
        url.searchParams.set('limit', String(params.limit ?? 100));
        url.searchParams.set('direction', 'BACKWARD');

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
                    `Loki returned HTTP ${res.status} for query_range`,
                  );
                }
                if (!res.ok) {
                  const bodyText = await res.text();
                  throw new AppError({
                    code: AppError.internal().code,
                    statusCode: res.status,
                    message: `Loki HTTP ${res.status}: ${bodyText || res.statusText}`,
                  });
                }
                return (await res.json()) as unknown;
              },
              config.MONITORING_TIMEOUT_MS,
              'loki.query_range',
            );
          },
          {
            maxAttempts: 2,
            baseDelayMs: 150,
            operationName: 'loki.query_range',
            shouldRetry: (err) => !(err instanceof AppError && err.statusCode < 500),
          },
        );

    const parsed = LokiQueryRangeResponseSchema.safeParse(response);
    if (!parsed.success) {
      logger.error('Malformed Loki API response', {
        query: params.query,
        issues: parsed.error.issues,
      });
      throw AppError.internal('Malformed Loki API response');
    }

    if (parsed.data.status !== 'success' || !parsed.data.data) {
      throw AppError.serviceUnavailable(
        `Loki query failed: ${parsed.data.error ?? 'unknown Loki error'}`,
      );
    }

    const entries: DiagnosticLogEntry[] = [];
    for (const stream of parsed.data.data.result) {
      for (const [tsNs, line] of stream.values) {
        entries.push(
          parseLokiLine(nanosecondsToIso(tsNs), line, stream.stream, params.serviceFallback),
        );
      }
    }

        entries.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
        return entries;
      },
    );
  }
}

export const lokiClient = new LokiClient();
