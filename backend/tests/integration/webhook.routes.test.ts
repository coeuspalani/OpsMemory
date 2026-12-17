import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ErrorCode,
  Incident,
  IncidentHistoryEventType,
  IncidentSeverity,
  IncidentSource,
  IncidentStatus,
} from '@opsmemory/shared';
import { createApp } from '../../src/app';
import { resetEnvConfigCache } from '../../src/config/env';
import { incidentRepository } from '../../src/db/repositories/incident.repository';
import { AppError } from '../../src/utils/app-error';

function buildIncident(overrides: Partial<Incident> = {}): Incident {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    incidentCode: 'INC-20261216-AABBCC',
    externalId: 'grafana:abc123:2026-12-16T02:50:00.000Z',
    fingerprint: 'abc123',
    alertName: 'HighHttp5xxErrorRate',
    title: 'High HTTP 5xx Error Rate on order-service',
    description: '5xx error rate exceeded 5%',
    severity: IncidentSeverity.SEV1,
    status: IncidentStatus.OPEN,
    source: IncidentSource.GRAFANA,
    serviceName: 'order-service',
    environment: 'simulation',
    labels: { alertname: 'HighHttp5xxErrorRate', service: 'order-service', severity: 'SEV1' },
    annotations: { summary: 'High HTTP 5xx Error Rate on order-service' },
    occurrenceCount: 1,
    startedAt: '2026-12-16T02:50:00.000Z',
    lastSeenAt: '2026-12-16T02:50:00.000Z',
    resolvedAt: null,
    createdAt: '2026-12-16T02:50:01.000Z',
    updatedAt: '2026-12-16T02:50:01.000Z',
    ...overrides,
  };
}

describe('Grafana Webhook & Incident Lifecycle Endpoints', () => {
  beforeEach(() => {
    process.env.DATABASE_URL = 'postgresql://opsmemory:pass@localhost:5432/opsmemory';
    process.env.NODE_ENV = 'test';
    resetEnvConfigCache();
  });

  it('POST /api/v1/webhooks/grafana ingests firing alert and returns 202', async () => {
    const createdIncident = buildIncident();
    const ingestSpy = vi
      .spyOn(incidentRepository, 'ingestNormalizedAlert')
      .mockResolvedValue({
        outcome: 'created',
        fingerprint: 'abc123',
        incident: createdIncident,
      });

    const app = createApp();
    const res = await request(app)
      .post('/api/v1/webhooks/grafana')
      .send({
        receiver: 'opsmemory-backend-webhook',
        status: 'firing',
        alerts: [
          {
            status: 'firing',
            labels: {
              alertname: 'HighHttp5xxErrorRate',
              service: 'order-service',
              severity: 'SEV1',
            },
            annotations: {
              summary: 'High HTTP 5xx Error Rate on order-service',
              description: '5xx error rate exceeded 5%',
            },
            startsAt: '2026-12-16T02:50:00Z',
            fingerprint: 'abc123',
          },
        ],
      });

    expect(res.status).toBe(202);
    expect(ingestSpy).toHaveBeenCalledOnce();
    expect(res.body).toMatchObject({
      status: 'accepted',
      processedCount: 1,
      createdCount: 1,
      duplicateCount: 0,
      resolvedCount: 0,
      incidents: [createdIncident],
    });
  });

  it('suppresses duplicate alerts without creating a new incident', async () => {
    const first = buildIncident({ occurrenceCount: 1 });
    const duplicate = buildIncident({ occurrenceCount: 2 });

    const ingestSpy = vi
      .spyOn(incidentRepository, 'ingestNormalizedAlert')
      .mockResolvedValueOnce({
        outcome: 'created',
        fingerprint: 'abc123',
        incident: first,
      })
      .mockResolvedValueOnce({
        outcome: 'duplicate',
        fingerprint: 'abc123',
        incident: duplicate,
      });

    const payload = {
      status: 'firing',
      alerts: [
        {
          status: 'firing',
          labels: { alertname: 'HighHttp5xxErrorRate', service: 'order-service' },
          annotations: { summary: '5xx spike' },
          fingerprint: 'abc123',
        },
      ],
    };

    const app = createApp();
    const res1 = await request(app).post('/api/v1/webhooks/grafana').send(payload);
    const res2 = await request(app).post('/api/v1/webhooks/grafana').send(payload);

    expect(res1.status).toBe(202);
    expect(res1.body.createdCount).toBe(1);
    expect(res2.status).toBe(202);
    expect(res2.body.createdCount).toBe(0);
    expect(res2.body.duplicateCount).toBe(1);
    expect(res2.body.incidents[0].id).toBe(res1.body.incidents[0].id);
    expect(res2.body.incidents[0].occurrenceCount).toBe(2);
    expect(ingestSpy).toHaveBeenCalledTimes(2);
  });

  it('rejects invalid or malformed webhook payloads with 400 VALIDATION_ERROR', async () => {
    const app = createApp();

    const emptyAlerts = await request(app)
      .post('/api/v1/webhooks/grafana')
      .send({ alerts: [] });
    expect(emptyAlerts.status).toBe(400);
    expect(emptyAlerts.body.error.code).toBe(ErrorCode.VALIDATION_ERROR);

    const malformedJson = await request(app)
      .post('/api/v1/webhooks/grafana')
      .set('Content-Type', 'application/json')
      .send('{"alerts": [invalid');
    expect(malformedJson.status).toBe(400);
    expect(malformedJson.body.error.code).toBe(ErrorCode.VALIDATION_ERROR);
  });

  it('surfaces PostgreSQL failures clearly with 500 DATABASE_ERROR', async () => {
    vi.spyOn(incidentRepository, 'ingestNormalizedAlert').mockRejectedValue(
      AppError.database('Failed to persist ingested alert in PostgreSQL'),
    );

    const app = createApp();
    const res = await request(app)
      .post('/api/v1/webhooks/grafana')
      .send({
        alerts: [
          {
            status: 'firing',
            labels: { alertname: 'HighCpuUtilization', service: 'user-service' },
          },
        ],
      });

    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe(ErrorCode.DATABASE_ERROR);
  });

  it('retrieves incident details, history, and validates lifecycle transitions', async () => {
    const incident = buildIncident();
    const history = [
      {
        id: '22222222-2222-4222-8222-222222222222',
        incidentId: incident.id,
        eventType: IncidentHistoryEventType.CREATED,
        fromStatus: null,
        toStatus: IncidentStatus.OPEN,
        message: 'Incident created',
        metadata: {},
        createdAt: '2026-12-16T02:50:01.000Z',
      },
    ];

    vi.spyOn(incidentRepository, 'list').mockResolvedValue({
      incidents: [incident],
      total: 1,
    });
    vi.spyOn(incidentRepository, 'findById').mockResolvedValue(incident);
    vi.spyOn(incidentRepository, 'getHistory').mockResolvedValue(history);
    vi.spyOn(incidentRepository, 'updateStatus').mockRejectedValue(
      AppError.conflict('Invalid incident lifecycle transition from OPEN to AWAITING_ENGINEER_FEEDBACK'),
    );

    const app = createApp();

    const listRes = await request(app).get('/api/v1/incidents?status=OPEN');
    expect(listRes.status).toBe(200);
    expect(listRes.body.incidents).toHaveLength(1);
    expect(listRes.body.pagination.total).toBe(1);

    const detailRes = await request(app).get(`/api/v1/incidents/${incident.id}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.incident.id).toBe(incident.id);
    expect(detailRes.body.history).toHaveLength(1);

    const historyRes = await request(app).get(`/api/v1/incidents/${incident.id}/history`);
    expect(historyRes.status).toBe(200);
    expect(historyRes.body.history).toHaveLength(1);

    const invalidTransitionRes = await request(app)
      .patch(`/api/v1/incidents/${incident.id}/status`)
      .send({ status: IncidentStatus.AWAITING_ENGINEER_FEEDBACK });
    expect(invalidTransitionRes.status).toBe(409);
    expect(invalidTransitionRes.body.error.code).toBe(ErrorCode.CONFLICT);
  });
});
