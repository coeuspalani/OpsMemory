import { beforeEach, describe, expect, it } from 'vitest';
import { resetEnvConfigCache } from '../../src/config/env';
import { LokiClient } from '../../src/integrations/monitoring/loki.client';
import { PrometheusClient } from '../../src/integrations/monitoring/prometheus.client';

describe('Prometheus & Loki HTTP Clients', () => {
  beforeEach(() => {
    process.env.DATABASE_URL = 'postgresql://opsmemory:pass@localhost:5432/opsmemory';
    process.env.PROMETHEUS_URL = 'http://prometheus:9090';
    process.env.LOKI_URL = 'http://loki:3100';
    resetEnvConfigCache();
  });

  it('queries Prometheus /api/v1/query_range and parses matrix samples', async () => {
    let capturedUrl = '';
    const prom = new PrometheusClient({
      fetchImpl: async (url) => {
        capturedUrl = url;
        return new Response(
          JSON.stringify({
            status: 'success',
            data: {
              resultType: 'matrix',
              result: [
                {
                  metric: { service: 'payment-service' },
                  values: [
                    [1765853400, '0.25'],
                    [1765853415, '0.95'],
                  ],
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    const result = await prom.queryRange({
      query: 'max(db_connection_utilization_ratio{service="payment-service"})',
      startIso: '2026-12-16T02:45:00.000Z',
      endIso: '2026-12-16T02:55:00.000Z',
      stepSeconds: 15,
    });

    expect(capturedUrl).toContain('http://prometheus:9090/api/v1/query_range');
    expect(capturedUrl).toContain('step=15s');
    expect(result.samples).toHaveLength(2);
    expect(result.samples[1]?.value).toBe(0.95);
  });

  it('queries Loki /loki/api/v1/query_range with nanosecond bounds and parses JSON logs', async () => {
    let capturedUrl = '';
    const loki = new LokiClient({
      fetchImpl: async (url) => {
        capturedUrl = url;
        return new Response(
          JSON.stringify({
            status: 'success',
            data: {
              resultType: 'streams',
              result: [
                {
                  stream: { service: 'payment-service', level: 'error' },
                  values: [
                    [
                      '1765853400000000000',
                      JSON.stringify({
                        timestamp: '2026-12-16T02:50:00.000Z',
                        level: 'error',
                        service: 'payment-service',
                        requestId: 'req-123',
                        message: 'Database connection pool exhausted',
                        error: { name: 'DbPoolExhaustedError', message: 'all 10 connections in use' },
                      }),
                    ],
                  ],
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    const entries = await loki.queryRange({
      query: '{service="payment-service", level=~"error|warn"}',
      startIso: '2026-12-16T02:45:00.000Z',
      endIso: '2026-12-16T02:55:00.000Z',
      serviceFallback: 'payment-service',
    });

    expect(capturedUrl).toContain('http://loki:3100/loki/api/v1/query_range');
    expect(capturedUrl).toContain('direction=BACKWARD');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      service: 'payment-service',
      level: 'error',
      requestId: 'req-123',
      message: 'Database connection pool exhausted: all 10 connections in use',
    });
  });

  it('surfaces exact Prometheus failure without swallowing errors', async () => {
    const prom = new PrometheusClient({
      fetchImpl: async () =>
        new Response('upstream bad gateway', { status: 503 }),
    });

    await expect(
      prom.queryRange({
        query: 'up',
        startIso: '2026-12-16T02:45:00.000Z',
        endIso: '2026-12-16T02:55:00.000Z',
        stepSeconds: 15,
      }),
    ).rejects.toThrow(/Prometheus returned HTTP 503/);
  });
});
