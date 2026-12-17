import { HindsightClient } from '@vectorize-io/hindsight-client';
import { getEnvConfig } from '../../config/env';
import { AppError } from '../../utils/app-error';
import { logger } from '../../utils/logger';
import { withRetry, withTimeout } from '../../utils/resilience';
import { diagnosticsTracker } from '../../telemetry/diagnostics-tracker';

export type HindsightBudget = 'low' | 'mid' | 'high';
export type HindsightTagsMatch = 'any' | 'all' | 'any_strict' | 'all_strict' | 'exact';

export interface HindsightRetainOptions {
  timestamp?: Date | string;
  context?: string;
  metadata?: Record<string, string>;
  tags?: string[];
  documentId?: string;
}

export interface HindsightRecallOptions {
  budget?: HindsightBudget;
  maxTokens?: number;
  tags?: string[];
  tagsMatch?: HindsightTagsMatch;
}

export interface HindsightRecallFact {
  id: string;
  text: string;
  type?: string;
  context?: string;
  metadata?: Record<string, string>;
  tags?: string[];
  entities?: string[];
  occurred_start?: string;
  occurred_end?: string;
  mentioned_at?: string;
  scores?: {
    reranker?: number;
    [key: string]: unknown;
  };
}

export interface HindsightRecallResponse {
  results: HindsightRecallFact[];
}

export interface HindsightReflectOptions {
  budget?: HindsightBudget;
  maxTokens?: number;
  tags?: string[];
  tagsMatch?: HindsightTagsMatch;
  includeFacts?: boolean;
}

export interface HindsightReflectResponse {
  text: string;
  based_on?: {
    memories?: HindsightRecallFact[];
    mental_models?: unknown[];
  };
}

export interface HindsightBankConfig {
  name?: string;
  background?: string;
}

/**
 * Subset of the official @vectorize-io/hindsight-client SDK interface used by OpsMemory.
 */
export interface HindsightSdkAdapter {
  createBank(bankId: string, config?: HindsightBankConfig): Promise<unknown>;
  retain(bankId: string, content: string, options?: HindsightRetainOptions): Promise<unknown>;
  recall(
    bankId: string,
    query: string,
    options?: HindsightRecallOptions,
  ): Promise<HindsightRecallResponse>;
  reflect(
    bankId: string,
    query: string,
    options?: HindsightReflectOptions,
  ): Promise<HindsightReflectResponse>;
}

function isRetryableHindsightError(err: unknown): boolean {
  if (err instanceof AppError) {
    return err.statusCode >= 500;
  }
  if (err && typeof err === 'object' && 'status' in err && typeof err.status === 'number') {
    return err.status >= 500 || err.status === 429;
  }
  if (err && typeof err === 'object' && 'statusCode' in err && typeof err.statusCode === 'number') {
    return err.statusCode >= 500 || err.statusCode === 429;
  }
  return true;
}

export class HindsightIntegrationClient {
  private sdkClient: HindsightSdkAdapter | null;
  private readonly ensuredBanks = new Set<string>();

  constructor(sdkClient?: HindsightSdkAdapter) {
    this.sdkClient = sdkClient ?? null;
  }

  isConfigured(): boolean {
    if (this.sdkClient) {
      return true;
    }
    const config = getEnvConfig();
    return Boolean(config.HINDSIGHT_API_URL);
  }

  private getClient(): HindsightSdkAdapter {
    if (this.sdkClient) {
      return this.sdkClient;
    }

    const config = getEnvConfig();
    if (!config.HINDSIGHT_API_URL) {
      throw AppError.serviceUnavailable(
        'Hindsight memory service is not configured (HINDSIGHT_API_URL missing)',
      );
    }

    this.sdkClient = new HindsightClient({
      baseUrl: config.HINDSIGHT_API_URL,
      apiKey: config.HINDSIGHT_API_KEY,
    }) as unknown as HindsightSdkAdapter;

    return this.sdkClient;
  }

  private async executeWithResilience<T>(
    operationName: string,
    fn: (client: HindsightSdkAdapter) => Promise<T>,
  ): Promise<T> {
    const config = getEnvConfig();
    let attempts = 1;

    return diagnosticsTracker.trackExternalApiCall(
      {
        provider: 'hindsight',
        operation: operationName,
        getAttemptCount: () => attempts,
      },
      async () => {
        const client = this.getClient();

        try {
          return await withRetry(
            (attempt) => {
              attempts = attempt;
              return withTimeout(
                () => fn(client),
                config.HINDSIGHT_TIMEOUT_MS,
                operationName,
              );
            },
            {
              maxAttempts: 2,
              baseDelayMs: 150,
              operationName,
              shouldRetry: isRetryableHindsightError,
            },
          );
        } catch (err) {
          if (err instanceof AppError) {
            throw err;
          }
          logger.error('Hindsight SDK operation failed', {
            operationName,
            error: err,
          });
          throw AppError.serviceUnavailable(
            `Hindsight operation "${operationName}" failed`,
            err,
          );
        }
      },
    );
  }

  async ensureBank(bankId: string, tenantId: string): Promise<void> {
    if (this.ensuredBanks.has(bankId)) {
      return;
    }

    await this.executeWithResilience('hindsight.createBank', (client) =>
      client.createBank(bankId, {
        name: `OpsMemory Tenant (${tenantId})`,
        background:
          'Persistent SRE incident intelligence bank storing distilled incident symptoms, verified root causes, resolutions, and failed troubleshooting attempts.',
      }),
    );

    this.ensuredBanks.add(bankId);
  }

  async retain(
    bankId: string,
    tenantId: string,
    content: string,
    options: HindsightRetainOptions,
  ): Promise<void> {
    await this.ensureBank(bankId, tenantId);
    await this.executeWithResilience('hindsight.retain', (client) =>
      client.retain(bankId, content, options),
    );
  }

  async recall(
    bankId: string,
    tenantId: string,
    query: string,
    options: HindsightRecallOptions,
  ): Promise<HindsightRecallResponse> {
    await this.ensureBank(bankId, tenantId);
    return this.executeWithResilience('hindsight.recall', (client) =>
      client.recall(bankId, query, options),
    );
  }

  async reflect(
    bankId: string,
    tenantId: string,
    query: string,
    options: HindsightReflectOptions,
  ): Promise<HindsightReflectResponse> {
    await this.ensureBank(bankId, tenantId);
    return this.executeWithResilience('hindsight.reflect', (client) =>
      client.reflect(bankId, query, options),
    );
  }
}

export const hindsightClient = new HindsightIntegrationClient();
