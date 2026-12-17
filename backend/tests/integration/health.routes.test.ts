import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ErrorCode } from '@opsmemory/shared';
import * as dbPool from '../../src/db/pool';
import { resetEnvConfigCache } from '../../src/config/env';
import { createApp } from '../../src/app';

describe('Health Check Endpoints', () => {
  beforeEach(() => {
    process.env.DATABASE_URL = 'postgresql://opsmemory:pass@localhost:5432/opsmemory';
    process.env.NODE_ENV = 'test';
    resetEnvConfigCache();
  });

  it('GET /health/live returns 200 and propagates request/investigation IDs', async () => {
    const app = createApp();
    const res = await request(app)
      .get('/health/live')
      .set('X-Request-Id', 'req-test-1')
      .set('X-Investigation-Id', 'inv-test-2');

    expect(res.status).toBe(200);
    expect(res.headers['x-request-id']).toBe('req-test-1');
    expect(res.headers['x-investigation-id']).toBe('inv-test-2');
    expect(res.body).toMatchObject({
      status: 'ok',
      service: 'opsmemory-backend',
      requestId: 'req-test-1',
    });
  });

  it('GET /api/v1/health returns 200 when PostgreSQL is healthy', async () => {
    vi.spyOn(dbPool, 'checkDatabaseHealth').mockResolvedValue({
      name: 'postgresql',
      status: 'ok',
      latencyMs: 3,
    });

    const app = createApp();
    const res = await request(app).get('/api/v1/health');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'ok',
      checks: {
        database: {
          name: 'postgresql',
          status: 'ok',
          latencyMs: 3,
        },
      },
    });
    expect(typeof res.body.requestId).toBe('string');
  });

  it('GET /health/ready returns 503 when PostgreSQL is down', async () => {
    vi.spyOn(dbPool, 'checkDatabaseHealth').mockResolvedValue({
      name: 'postgresql',
      status: 'down',
      latencyMs: 12,
      message: 'Connection refused',
    });

    const app = createApp();
    const res = await request(app).get('/health/ready');

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      status: 'not_ready',
      checks: {
        database: {
          name: 'postgresql',
          status: 'down',
          message: 'Connection refused',
        },
      },
    });
  });

  it('returns standardized 404 JSON error for unknown routes', async () => {
    const app = createApp();
    const res = await request(app).get('/api/v1/does-not-exist');

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({
      error: {
        code: ErrorCode.NOT_FOUND,
      },
    });
    expect(typeof res.body.error.requestId).toBe('string');
  });
});
