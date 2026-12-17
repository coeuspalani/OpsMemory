import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ErrorCode } from '@opsmemory/shared';
import { resetEnvConfigCache } from '../../src/config/env';
import { GroqLlmService, GroqSdkAdapter } from '../../src/integrations/groq/groq.client';
import { RootCauseLlmOutputSchema } from '../../src/agents/root-cause-analysis.agent';

describe('GroqLlmService Unit Tests', () => {
  beforeEach(() => {
    process.env.DATABASE_URL = 'postgresql://opsmemory:pass@localhost:5432/opsmemory';
    process.env.GROQ_API_KEY = 'gsk_test_dummy_key';
    resetEnvConfigCache();
  });

  it('parses fenced JSON and validates against Zod schema', async () => {
    const adapter: GroqSdkAdapter = {
      createChatCompletion: async () => ({
        choices: [
          {
            message: {
              content: '```json\n{"hypothesis":"Pool exhausted","confidence":0.8}\n```',
            },
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
      }),
    };

    const groq = new GroqLlmService(adapter);
    const result = await groq.generateStructuredJson({
      operationName: 'test.parse',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      schema: z.object({ hypothesis: z.string(), confidence: z.number() }),
    });

    expect(result.data).toEqual({ hypothesis: 'Pool exhausted', confidence: 0.8 });
  });

  it('rejects malformed JSON from Groq with BAD_GATEWAY', async () => {
    const adapter: GroqSdkAdapter = {
      createChatCompletion: async () => ({
        choices: [{ message: { content: '{not-valid-json' } }],
      }),
    };

    const groq = new GroqLlmService(adapter);
    await expect(
      groq.generateStructuredJson({
        operationName: 'test.malformed',
        systemPrompt: 'sys',
        userPrompt: 'usr',
        schema: z.object({ ok: z.boolean() }),
      }),
    ).rejects.toMatchObject({
      code: ErrorCode.BAD_GATEWAY,
      statusCode: 502,
    });
  });

  it('rejects JSON failing Zod schema validation', async () => {
    const adapter: GroqSdkAdapter = {
      createChatCompletion: async () => ({
        choices: [{ message: { content: JSON.stringify({ wrongField: 123 }) } }],
      }),
    };

    const groq = new GroqLlmService(adapter);
    await expect(
      groq.generateStructuredJson({
        operationName: 'test.schema-fail',
        systemPrompt: 'sys',
        userPrompt: 'usr',
        schema: z.object({ hypothesis: z.string() }),
      }),
    ).rejects.toMatchObject({
      code: ErrorCode.BAD_GATEWAY,
      statusCode: 502,
    });
  });

  it('retries transient 503 Groq failures and succeeds on retry', async () => {
    let calls = 0;
    const adapter: GroqSdkAdapter = {
      createChatCompletion: async () => {
        calls += 1;
        if (calls === 1) {
          const err = new Error('Service unavailable') as Error & { status: number };
          err.status = 503;
          throw err;
        }
        return {
          choices: [{ message: { content: JSON.stringify({ status: 'ok' }) } }],
        };
      },
    };

    const groq = new GroqLlmService(adapter);
    const result = await groq.generateStructuredJson({
      operationName: 'test.retry',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      schema: z.object({ status: z.string() }),
    });

    expect(calls).toBe(2);
    expect(result.data).toEqual({ status: 'ok' });
  });

  it('normalizes numeric confidence and string uncertainty arrays in RootCauseLlmOutputSchema', () => {
    const parsed = RootCauseLlmOutputSchema.parse({
      rankedHypotheses: [
        {
          hypothesis: 'Database pool saturation',
          explanation: 'Active connections reached max pool size.',
          confidence: 0.78,
          supportingEvidence: ['db_connection_utilization_ratio=1'],
        },
      ],
      overallConfidence: 0.78,
      historicalMemoryReferences: [{ id: 'mem-1', relevant: false }],
      uncertaintyAndLimitations: 'Limited historical baseline data.',
      analysisSummary: 'Pool exhaustion is the primary root cause.',
    });

    expect(parsed.rankedHypotheses[0]).toMatchObject({
      rank: 1,
      title: 'Database pool saturation',
      confidence: { score: 0.78, level: 'HIGH' },
    });
    expect(parsed.overallConfidence).toMatchObject({ score: 0.78, level: 'HIGH' });
    expect(parsed.uncertaintyAndLimitations).toEqual(['Limited historical baseline data.']);
    expect(parsed.historicalMemoryReferences[0]).toMatchObject({
      memoryId: 'mem-1',
      historicalIncidentId: null,
      isRelevant: false,
    });
  });

  it('waits and retries on HTTP 429 rate-limit messages with retry-after duration', async () => {
    let calls = 0;
    const adapter: GroqSdkAdapter = {
      createChatCompletion: async () => {
        calls += 1;
        if (calls === 1) {
          const err = new Error(
            'Rate limit reached: Please try again in 0.05s.',
          ) as Error & { status: number };
          err.status = 429;
          throw err;
        }
        return {
          choices: [{ message: { content: JSON.stringify({ status: 'recovered' }) } }],
        };
      },
    };

    const groq = new GroqLlmService(adapter);
    const result = await groq.generateStructuredJson({
      operationName: 'test.ratelimit',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      schema: z.object({ status: z.string() }),
    });

    expect(calls).toBe(2);
    expect(result.data).toEqual({ status: 'recovered' });
  });
});
