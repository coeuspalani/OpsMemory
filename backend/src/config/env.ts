import path from 'path';
import dotenv from 'dotenv';
import { z } from 'zod';

const optionalNonEmptyUrl = z
  .string()
  .trim()
  .transform((val) => (val === '' ? undefined : val))
  .pipe(z.string().url().optional());

const optionalNonEmptyString = z
  .string()
  .trim()
  .transform((val) => (val === '' ? undefined : val));

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  SERVICE_NAME: z.string().trim().min(1).default('opsmemory-backend'),
  SERVICE_VERSION: z.string().trim().min(1).default('0.1.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  CORS_ORIGIN: z.string().trim().min(1).default('http://localhost:3000'),

  // PostgreSQL
  DATABASE_URL: z
    .string()
    .trim()
    .min(1, 'DATABASE_URL is required')
    .refine(
      (val) => val.startsWith('postgres://') || val.startsWith('postgresql://'),
      'DATABASE_URL must be a valid PostgreSQL connection URI',
    ),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  DB_CONNECTION_TIMEOUT_MS: z.coerce.number().int().min(500).max(60000).default(5000),
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(500).max(120000).default(10000),

  // Future Phase 2 & 3 integrations (optional in foundation)
  GROQ_API_KEY: optionalNonEmptyString.optional(),
  GROQ_MODEL: z.string().trim().min(1).default('llama-3.3-70b-versatile'),
  GROQ_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(15000),
  HINDSIGHT_API_URL: optionalNonEmptyUrl.optional(),
  HINDSIGHT_API_KEY: optionalNonEmptyString.optional(),
  HINDSIGHT_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(10000),
  HINDSIGHT_RECALL_MIN_SCORE: z.coerce.number().min(0).max(1).default(0.3),
  PROMETHEUS_URL: optionalNonEmptyUrl.optional(),
  LOKI_URL: optionalNonEmptyUrl.optional(),
  GRAFANA_URL: optionalNonEmptyUrl.optional(),
  MONITORING_TIMEOUT_MS: z.coerce.number().int().min(500).max(60000).default(8000),
  ORCHESTRATOR_STAGE_TIMEOUT_MS: z.coerce.number().int().min(1000).max(180000).default(30000),
  DEFAULT_TENANT_ID: z.string().trim().min(1).default('default'),
  PROMETHEUS_TARGETS_FILE: optionalNonEmptyString.optional(),
  SERVICE_PROBER_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  SERVICE_PROBER_TICK_MS: z.coerce.number().int().min(5000).max(300000).default(15000),
});

export type EnvConfig = z.infer<typeof envSchema>;

let cachedConfig: EnvConfig | null = null;

/**
 * Loads environment files from backend/.env and workspace root .env (without overwriting
 * already-set process environment variables) and validates against envSchema.
 */
export function loadEnvConfig(rawEnv: NodeJS.ProcessEnv = process.env): EnvConfig {
  const result = envSchema.safeParse(rawEnv);
  if (!result.success) {
    const formattedIssues = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${formattedIssues}`);
  }
  return result.data;
}

export function getEnvConfig(): EnvConfig {
  if (cachedConfig) {
    return cachedConfig;
  }

  // Load local .env files for convenience in development without overriding explicit env vars
  dotenv.config({ path: path.resolve(process.cwd(), '.env') });
  dotenv.config({ path: path.resolve(process.cwd(), '../.env') });

  cachedConfig = loadEnvConfig(process.env);
  return cachedConfig;
}

export function resetEnvConfigCache(): void {
  cachedConfig = null;
}
