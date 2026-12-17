import { describe, expect, it } from 'vitest';
import { DbPoolExhaustedError, SimulatedDbPool } from './db-pool';
import { FaultController } from './fault-injector';
import { ServiceLogger } from './logger';
import { ServiceMetrics } from './metrics';

describe('FaultController & SimulatedDbPool', () => {
  it('marks DB pool exhausted on db_exhaustion fault and recovers on reset', async () => {
    const logger = new ServiceLogger('test-service');
    const metrics = new ServiceMetrics('test-service');
    const dbPool = new SimulatedDbPool('test-service', 5, metrics);
    const faults = new FaultController('test-service', logger, metrics, dbPool);

    expect(dbPool.getStats().exhausted).toBe(false);

    faults.inject({
      type: 'db_exhaustion',
      durationMs: 30_000,
      errorProbability: 0.8,
      latencyMs: 1000,
      cpuIntensity: 0.8,
    });

    expect(dbPool.getStats()).toMatchObject({
      active: 5,
      max: 5,
      utilizationRatio: 1,
      exhausted: true,
    });

    await expect(dbPool.withConnection(async () => 'ok')).rejects.toBeInstanceOf(
      DbPoolExhaustedError,
    );

    faults.reset('db_exhaustion');
    expect(dbPool.getStats().exhausted).toBe(false);
    await expect(dbPool.withConnection(async () => 'ok', 0)).resolves.toBe('ok');
  });
});
