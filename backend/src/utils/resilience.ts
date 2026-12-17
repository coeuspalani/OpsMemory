import { AppError } from './app-error';
import { logger } from './logger';

export interface RetryOptions {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs?: number;
  operationName: string;
  shouldRetry?: (err: unknown) => boolean;
  getRetryDelayMs?: (err: unknown, attempt: number) => number | undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Wraps a promise with a strict timeout, rejecting with AppError.timeout if exceeded.
 */
export async function withTimeout<T>(
  operation: () => Promise<T>,
  timeoutMs: number,
  operationName: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(AppError.timeout(`Operation "${operationName}" timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    return await Promise.race([operation(), timeoutPromise]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/**
 * Retries an async operation with exponential backoff and full jitter.
 * Never swallows errors; throws the final failure after maxAttempts.
 */
export async function withRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options: RetryOptions,
): Promise<T> {
  const {
    maxAttempts,
    baseDelayMs,
    maxDelayMs = 10_000,
    operationName,
    shouldRetry,
    getRetryDelayMs,
  } = options;

  if (maxAttempts < 1) {
    throw new RangeError('maxAttempts must be at least 1');
  }

  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (err) {
      lastError = err;
      const retryable = attempt < maxAttempts && (shouldRetry ? shouldRetry(err) : true);
      if (!retryable) {
        throw err;
      }

      const customDelayMs = getRetryDelayMs?.(err, attempt);
      const exponentialMs = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const jitterMs = Math.floor(Math.random() * Math.max(1, Math.floor(exponentialMs * 0.25)));
      const delayMs =
        customDelayMs !== undefined && Number.isFinite(customDelayMs) && customDelayMs > 0
          ? Math.min(15_000, Math.ceil(customDelayMs))
          : exponentialMs + jitterMs;

      logger.warn('Retrying transient operation failure', {
        operationName,
        attempt,
        maxAttempts,
        delayMs,
        error: err,
      });

      await sleep(delayMs);
    }
  }

  throw lastError;
}
