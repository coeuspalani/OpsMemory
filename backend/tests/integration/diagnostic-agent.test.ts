import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  IncidentSeverity,
  IncidentSource,
  IncidentStatus,
} from '@opsmemory/shared';
import { DiagnosticAgent } from '../../src/agents/diagnostic.agent';
import { createApp } from '../../src/app';
import { resetEnvConfigCache } from '../../src/config/env';
import { incidentRepository } from '../../src/db/repositories/incident.repository';
import { LokiClient } from '../../src/integrations/monitoring/loki.client';
import { PrometheusClient } from '../../src/integrations/monitoring/prometheus.client';

describe('Diagnostic Agent Scenarios', () => {
  beforeEach(() => {
    process.env.DATABASE_URL = 'postgresql://opsmemory:pass@localhost:5432/opsmemory';
    process.env.PROMETHEUS_URL = 'http://prometheus:9090';
    process.env.LOKI_URL = 'http://loki:3100';
    process.env.NODE_ENV = 'test';
    resetEnvConfigCache();
  });

  it('diagnoses Payment Service DB connection exhaustion using real Prometheus + Loki shapes and baseline comparison', async () => {
    const prometheus = new PrometheusClient({
      fetchImpl: async (url) => {
        const parsed = new URL(url);
        const query = parsed.searchParams.get('query') || '';
        const start = parsed.searchParams.get('start') || '';
        const isBaseline = start.includes('02:14');

        let val = '0';
        if (query.includes('db_connection_utilization_ratio')) {
          val = isBaseline ? '20' : '100';
        } else if (query.includes('db_connections_active')) {
          val = isBaseline ? '2' : '10';
        } else if (query.includes('db_connections_max')) {
          val = '10';
        } else if (query.includes('http_errors_total)')) {
          val = isBaseline ? '0' : '1.4';
        } else if (query.includes('100 * (sum(rate(http_errors_total')) {
          val = isBaseline ? '0' : '68';
        } else if (query.includes('histogram_quantile')) {
          val = isBaseline ? '0.04' : '1.85';
        } else if (query.includes('service_availability')) {
          val = isBaseline ? '1' : '0';
        } else if (query.includes('process_cpu_utilization_percent')) {
          val = isBaseline ? '12' : '42';
        } else if (query.includes('process_memory_utilization_percent')) {
          val = '28';
        } else if (query.includes('http_requests_total')) {
          val = '2.1';
        }

        return new Response(
          JSON.stringify({
            status: 'success',
            data: {
              resultType: 'matrix',
              result: [
                {
                  metric: { service: 'payment-service' },
                  values: [[1765853400, val]],
                },
              ],
            },
          }),
          { status: 200 },
        );
      },
    });

    const loki = new LokiClient({
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            status: 'success',
            data: {
              resultType: 'streams',
              result: [
                {
                  stream: { service: 'payment-service', level: 'error' },
                  values: [
                    [
                      '1765853410000000000',
                      JSON.stringify({
                        timestamp: '2026-12-16T02:50:10.000Z',
                        level: 'error',
                        service: 'payment-service',
                        requestId: 'req-1',
                        message: 'Database connection pool exhausted: all 10 connections in use',
                      }),
                    ],
                    [
                      '1765853420000000000',
                      JSON.stringify({
                        timestamp: '2026-12-16T02:50:20.000Z',
                        level: 'error',
                        service: 'payment-service',
                        requestId: 'req-2',
                        message: 'Database connection pool exhausted: all 10 connections in use',
                      }),
                    ],
                  ],
                },
              ],
            },
          }),
          { status: 200 },
        ),
    });

    const agent = new DiagnosticAgent(prometheus, loki);
    const result = await agent.diagnoseIncident({
      incidentId: 'inc-pay-1',
      investigationId: 'inv-pay-1',
      affectedService: 'payment-service',
      detectedAt: '2026-12-16T02:50:00.000Z',
      now: new Date('2026-12-16T02:55:00.000Z'),
    });

    expect(result.incidentId).toBe('inc-pay-1');
    expect(result.investigationId).toBe('inv-pay-1');
    expect(result.affectedService).toBe('payment-service');
    expect(result.metricsRetrieved).toHaveLength(10);
    expect(result.relevantLogEntries).toHaveLength(2);
    expect(result.recurringErrorPatterns[0]?.count).toBe(2);

    const anomalyCodes = result.observedAnomalies.map((a) => a.code);
    expect(anomalyCodes).toContain('DB_CONNECTION_EXHAUSTION');
    expect(anomalyCodes).toContain('HIGH_5XX_ERROR_RATE');
    expect(anomalyCodes).toContain('ELEVATED_P95_LATENCY');
    expect(anomalyCodes).toContain('SERVICE_UNAVAILABLE');
    expect(anomalyCodes).toContain('RECURRING_ERROR_LOGS');

    const dbMetric = result.metricsRetrieved.find(
      (m) => m.metricName === 'db_connection_utilization_percent',
    );
    expect(dbMetric?.baselineAverage).toBe(20);
    expect(dbMetric?.currentValue).toBe(100);
    expect(dbMetric?.deltaPercent).toBe(400);
    expect(result.evidenceTimestamps.length).toBeGreaterThan(0);
    expect(result.missingInformation).toHaveLength(0);
    expect(result.diagnosticSummary).toContain('DB_CONNECTION_EXHAUSTION');
  });

  it('never invents metrics or logs when Prometheus and Loki fail, recording exact errors in missingInformation', async () => {
    const failingProm = new PrometheusClient({
      fetchImpl: async () => new Response('Prometheus offline', { status: 503 }),
    });
    const failingLoki = new LokiClient({
      fetchImpl: async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:3100');
      },
    });

    const agent = new DiagnosticAgent(failingProm, failingLoki);
    const result = await agent.diagnoseIncident({
      incidentId: 'inc-fail-1',
      investigationId: 'inv-fail-1',
      affectedService: 'order-service',
      detectedAt: '2026-12-16T02:50:00.000Z',
    });

    expect(result.relevantLogEntries).toEqual([]);
    expect(result.observedAnomalies).toEqual([]);
    expect(result.metricsRetrieved.every((m) => m.status === 'failed' && m.currentValue === null)).toBe(true);
    expect(result.missingInformation.some((m) => m.source === 'prometheus')).toBe(true);
    expect(
      result.missingInformation.some(
        (m) => m.source === 'loki' && m.reason.includes('ECONNREFUSED'),
      ),
    ).toBe(true);
  });

  it('detects downstream failure and CPU spike anomalies on Order Service', async () => {
    const prometheus = new PrometheusClient({
      fetchImpl: async (url) => {
        const query = new URL(url).searchParams.get('query') || '';
        const val = query.includes('process_cpu_utilization_percent')
          ? '91.5'
          : query.includes('service_availability')
            ? '1'
            : '0.2';
        return new Response(
          JSON.stringify({
            status: 'success',
            data: {
              resultType: 'matrix',
              result: [{ metric: { service: 'order-service' }, values: [[1765853400, val]] }],
            },
          }),
          { status: 200 },
        );
      },
    });

    const loki = new LokiClient({
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            status: 'success',
            data: {
              resultType: 'streams',
              result: [
                {
                  stream: { service: 'order-service', level: 'error' },
                  values: [
                    [
                      '1765853400000000000',
                      JSON.stringify({
                        timestamp: '2026-12-16T02:50:00.000Z',
                        level: 'error',
                        service: 'order-service',
                        downstreamService: 'payment-service',
                        message: 'Downstream service call failed: HTTP 502',
                      }),
                    ],
                  ],
                },
              ],
            },
          }),
          { status: 200 },
        ),
    });

    const agent = new DiagnosticAgent(prometheus, loki);
    const result = await agent.diagnoseIncident({
      incidentId: 'inc-ord-1',
      investigationId: 'inv-ord-1',
      affectedService: 'order-service',
      detectedAt: '2026-12-16T02:50:00.000Z',
    });

    const codes = result.observedAnomalies.map((a) => a.code);
    expect(codes).toContain('HIGH_CPU_UTILIZATION');
    expect(codes).toContain('DOWNSTREAM_FAILURE_DETECTED');
  });

  it('POST /api/v1/incidents/:id/diagnose triggers DiagnosticAgent for an ingested incident', async () => {
    const incidentId = '11111111-1111-4111-8111-111111111111';
    vi.spyOn(incidentRepository, 'findById').mockResolvedValue({
      id: incidentId,
      incidentCode: 'INC-20261216-AABBCC',
      externalId: 'grafana:fp1',
      fingerprint: 'fp1',
      alertName: 'DatabaseConnectionExhaustion',
      title: 'DB pool exhausted on payment-service',
      description: 'Pool reached 100%',
      severity: IncidentSeverity.SEV1,
      status: IncidentStatus.OPEN,
      source: IncidentSource.GRAFANA,
      serviceName: 'payment-service',
      environment: 'simulation',
      labels: { service: 'payment-service' },
      annotations: {},
      occurrenceCount: 1,
      startedAt: '2026-12-16T02:50:00.000Z',
      lastSeenAt: '2026-12-16T02:50:00.000Z',
      resolvedAt: null,
      createdAt: '2026-12-16T02:50:01.000Z',
      updatedAt: '2026-12-16T02:50:01.000Z',
    });

    const app = createApp();
    // Unset PROMETHEUS_URL/LOKI_URL to confirm graceful diagnostic report when unconfigured
    delete process.env.PROMETHEUS_URL;
    delete process.env.LOKI_URL;
    resetEnvConfigCache();

    const res = await request(app)
      .post(`/api/v1/incidents/${incidentId}/diagnose`)
      .set('X-Investigation-Id', 'inv-http-1');

    expect(res.status).toBe(200);
    expect(res.body.diagnostic).toMatchObject({
      incidentId,
      investigationId: 'inv-http-1',
      affectedService: 'payment-service',
    });
    expect(res.body.diagnostic.missingInformation.length).toBeGreaterThan(0);
  });
});
