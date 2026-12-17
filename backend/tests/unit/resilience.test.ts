import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@opsmemory/shared';
import { AppError } from '../../src/utils/app-error';
import { withRetry, withTimeout } from '../../src/utils/resilience';

describe('withTimeout', () => {
  it('returns result when operation finishes within timeout', async () => {
    const result = await withTimeout(async () => 'ok', 200, 'fast-op');
    expect(result).toBe('ok');
  });

  it('rejects with AppError.timeout when operation exceeds timeout', async () => {
    await expect(
      withTimeout(
        () => new Promise((resolve) => setTimeout(() => resolve('late'), 200)),
        15,
        'slow-op',
      ),
    ).rejects.toMatchObject({
      code: ErrorCode.TIMEOUT_ERROR,
      statusCode: 504,
    });
  });
});

describe('withRetry', () => {
  it('retries transient failures and succeeds', async () => {
    let attempts = 0;
    const result = await withRetry(
      async () => {
        attempts += 1;
        if (attempts < 3) {
          throw new Error('transient');
        }
        return 'recovered';
      },
      {
        maxAttempts: 3,
        baseDelayMs: 5,
        operationName: 'test.retry',
      },
    );

    expect(result).toBe('recovered');
    expect(attempts).toBe(3);
  });

  it('stops retrying immediately when shouldRetry returns false', async () => {
    let attempts = 0;
    await expect(
      withRetry(
        async () => {
          attempts += 1;
          throw AppError.validation('bad input');
        },
        {
          maxAttempts: 3,
          baseDelayMs: 5,
          operationName: 'test.non-retryable',
          shouldRetry: (err) => !(err instanceof AppError && err.statusCode < 500),
        },
      ),
    ).rejects.toThrow('bad input');

    expect(attempts).toBe(1);
  });
});
