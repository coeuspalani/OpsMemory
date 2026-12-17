import { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import { ComponentHealth } from '@opsmemory/shared';
import { getEnvConfig } from '../config/env';
import { AppError } from '../utils/app-error';
import { logger } from '../utils/logger';
import { withRetry, withTimeout } from '../utils/resilience';

let pool: Pool | null = null;

export function getDatabasePool(): Pool {
  if (pool) {
    return pool;
  }

  const config = getEnvConfig();
  pool = new Pool({
    connectionString: config.DATABASE_URL,
    max: config.DB_POOL_MAX,
    connectionTimeoutMillis: config.DB_CONNECTION_TIMEOUT_MS,
    idleTimeoutMillis: 30_000,
    statement_timeout: config.DB_STATEMENT_TIMEOUT_MS,
  });

  pool.on('error', (err) => {
    logger.error('Unexpected PostgreSQL idle client error', { error: err });
  });

  return pool;
}

export async function queryDatabase<T extends QueryResultRow = QueryResultRow>(
  sql: string,
  params: unknown[] = [],
): Promise<QueryResult<T>> {
  const dbPool = getDatabasePool();
  const config = getEnvConfig();

  try {
    return await withTimeout(
      () => dbPool.query<T>(sql, params),
      config.DB_STATEMENT_TIMEOUT_MS,
      'postgres.query',
    );
  } catch (err) {
    if (err instanceof AppError) {
      throw err;
    }
    logger.error('PostgreSQL query failed', { error: err });
    throw AppError.database('Database query failed', err);
  }
}

export async function withDatabaseClient<T>(
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const dbPool = getDatabasePool();
  const client = await dbPool.connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

export async function checkDatabaseHealth(): Promise<ComponentHealth> {
  const start = Date.now();
  const config = getEnvConfig();

  try {
    await withRetry(
      () =>
        withTimeout(
          () => getDatabasePool().query('SELECT 1 AS ok'),
          config.DB_CONNECTION_TIMEOUT_MS,
          'postgres.healthcheck',
        ),
      {
        maxAttempts: 2,
        baseDelayMs: 100,
        operationName: 'postgres.healthcheck',
      },
    );

    return {
      name: 'postgresql',
      status: 'ok',
      latencyMs: Date.now() - start,
    };
  } catch (err) {
    logger.error('PostgreSQL health check failed', { error: err });
    return {
      name: 'postgresql',
      status: 'down',
      latencyMs: Date.now() - start,
      message: err instanceof Error ? err.message : 'Database connection failed',
    };
  }
}

export async function closeDatabasePool(): Promise<void> {
  if (pool) {
    const activePool = pool;
    pool = null;
    await activePool.end();
    logger.info('PostgreSQL connection pool closed');
  }
}
