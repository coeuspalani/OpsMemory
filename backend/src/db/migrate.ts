import fsSync from 'fs';
import fs from 'fs/promises';
import path from 'path';
import { getEnvConfig } from '../config/env';
import { logger } from '../utils/logger';
import { closeDatabasePool, withDatabaseClient } from './pool';

function resolveMigrationsDir(): string {
  const localDir = path.resolve(__dirname, 'migrations');
  if (fsSync.existsSync(localDir)) {
    return localDir;
  }
  return path.resolve(__dirname, '../../src/db/migrations');
}

export async function runMigrations(): Promise<void> {
  getEnvConfig();
  const migrationsDir = resolveMigrationsDir();
  const entries = await fs.readdir(migrationsDir);
  const sqlFiles = entries.filter((name) => name.endsWith('.sql')).sort();

  await withDatabaseClient(async (client) => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    for (const file of sqlFiles) {
      const existing = await client.query<{ filename: string }>(
        'SELECT filename FROM schema_migrations WHERE filename = $1',
        [file],
      );

      if (existing.rowCount && existing.rowCount > 0) {
        logger.debug('Skipping already applied migration', { migration: file });
        continue;
      }

      const fullPath = path.join(migrationsDir, file);
      const sql = await fs.readFile(fullPath, 'utf8');

      logger.info('Applying database migration', { migration: file });
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
        await client.query('COMMIT');
        logger.info('Applied database migration', { migration: file });
      } catch (err) {
        await client.query('ROLLBACK');
        logger.error('Database migration failed; rolled back', { migration: file, error: err });
        throw err;
      }
    }
  });
}

if (require.main === module) {
  runMigrations()
    .then(async () => {
      await closeDatabasePool();
      process.exit(0);
    })
    .catch(async (err) => {
      logger.error('Migration runner exited with error', { error: err });
      await closeDatabasePool();
      process.exit(1);
    });
}
