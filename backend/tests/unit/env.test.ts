import { describe, expect, it } from 'vitest';
import { loadEnvConfig } from '../../src/config/env';

describe('loadEnvConfig', () => {
  it('loads valid environment configuration with defaults', () => {
    const config = loadEnvConfig({
      DATABASE_URL: 'postgresql://opsmemory:pass@localhost:5432/opsmemory',
    });

    expect(config.NODE_ENV).toBe('development');
    expect(config.PORT).toBe(4000);
    expect(config.DB_POOL_MAX).toBe(10);
    expect(config.GROQ_API_KEY).toBeUndefined();
    expect(config.HINDSIGHT_API_URL).toBeUndefined();
  });

  it('rejects missing DATABASE_URL', () => {
    expect(() => loadEnvConfig({})).toThrow(/Invalid environment configuration/);
  });

  it('rejects non-postgres DATABASE_URL', () => {
    expect(() =>
      loadEnvConfig({
        DATABASE_URL: 'mysql://user:pass@localhost:3306/db',
      }),
    ).toThrow(/DATABASE_URL/);
  });

  it('rejects invalid optional integration URL when provided', () => {
    expect(() =>
      loadEnvConfig({
        DATABASE_URL: 'postgresql://opsmemory:pass@localhost:5432/opsmemory',
        PROMETHEUS_URL: 'not-a-url',
      }),
    ).toThrow(/PROMETHEUS_URL/);
  });
});
