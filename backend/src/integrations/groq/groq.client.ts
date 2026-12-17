import Groq from 'groq-sdk';
import { ZodType, ZodTypeDef } from 'zod';
import { ErrorCode } from '@opsmemory/shared';
import { getEnvConfig } from '../../config/env';
import { AppError } from '../../utils/app-error';
import { logger } from '../../utils/logger';
import { withRetry, withTimeout } from '../../utils/resilience';
import { diagnosticsTracker } from '../../telemetry/diagnostics-tracker';

export interface GroqToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface GroqToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface GroqChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: GroqToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface GroqCompletionRequest {
  model: string;
  messages: GroqChatMessage[];
  temperature?: number;
  max_tokens?: number;
  response_format?: { type: 'json_object' } | { type: 'text' };
  tools?: GroqToolDefinition[];
  tool_choice?: 'auto' | 'none';
}

export interface GroqCompletionResponse {
  choices: Array<{
    message: {
      content: string | null;
      tool_calls?: GroqToolCall[];
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

export interface GroqSdkAdapter {
  createChatCompletion(request: GroqCompletionRequest): Promise<GroqCompletionResponse>;
}

function isRetryableGroqError(err: unknown): boolean {
  if (err instanceof AppError) {
    return err.statusCode >= 500 || err.statusCode === 429;
  }
  if (err && typeof err === 'object' && 'status' in err && typeof err.status === 'number') {
    return err.status === 429 || err.status >= 500;
  }
  return true;
}

function extractGroqRetryDelayMs(err: unknown): number | undefined {
  const msg = err instanceof Error ? err.message : String(err);
  const secMatch = msg.match(/try again in\s+(\d+(?:\.\d+)?)s/i);
  if (secMatch && secMatch[1]) {
    const secs = Number(secMatch[1]);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(15_000, Math.ceil(secs * 1000) + 300);
    }
  }
  const msMatch = msg.match(/try again in\s+(\d+(?:\.\d+)?)ms/i);
  if (msMatch && msMatch[1]) {
    const ms = Number(msMatch[1]);
    if (Number.isFinite(ms) && ms > 0) {
      return Math.min(15_000, Math.ceil(ms) + 200);
    }
  }
  return undefined;
}

function extractJsonString(raw: string): string {
  const trimmed = raw.trim();
  const fencedMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fencedMatch && fencedMatch[1]) {
    return fencedMatch[1].trim();
  }
  return trimmed;
}

export class GroqLlmService {
  private sdkAdapter: GroqSdkAdapter | null;

  constructor(sdkAdapter?: GroqSdkAdapter) {
    this.sdkAdapter = sdkAdapter ?? null;
  }

  isConfigured(): boolean {
    if (this.sdkAdapter) {
      return true;
    }
    return Boolean(getEnvConfig().GROQ_API_KEY);
  }

  getConfiguredModel(): string {
    return getEnvConfig().GROQ_MODEL;
  }

  private getAdapter(): GroqSdkAdapter {
    if (this.sdkAdapter) {
      return this.sdkAdapter;
    }

    const config = getEnvConfig();
    if (!config.GROQ_API_KEY) {
      throw AppError.serviceUnavailable(
        'Groq LLM service is not configured (GROQ_API_KEY missing)',
      );
    }

    const client = new Groq({
      apiKey: config.GROQ_API_KEY,
      timeout: config.GROQ_TIMEOUT_MS,
      maxRetries: 0,
    });

    this.sdkAdapter = {
      createChatCompletion: async (request) => {
        const completion = await client.chat.completions.create({
          model: request.model,
          messages: request.messages as never,
          temperature: request.temperature,
          max_tokens: request.max_tokens,
          response_format: request.response_format,
          tools: request.tools as never,
          tool_choice: request.tool_choice,
        });
        return {
          choices: completion.choices.map((choice) => ({
            message: {
              content: choice.message?.content ?? null,
              tool_calls: choice.message?.tool_calls?.map((tc) => ({
                id: tc.id,
                type: 'function' as const,
                function: {
                  name: tc.function.name,
                  arguments: tc.function.arguments,
                },
              })),
            },
          })),
          usage: completion.usage
            ? {
                prompt_tokens: completion.usage.prompt_tokens,
                completion_tokens: completion.usage.completion_tokens,
                total_tokens: completion.usage.total_tokens,
              }
            : undefined,
        };
      },
    };

    return this.sdkAdapter;
  }

  async createToolCompletion(options: {
    operationName: string;
    messages: GroqChatMessage[];
    tools: GroqToolDefinition[];
    toolChoice?: 'auto' | 'none';
    temperature?: number;
    maxTokens?: number;
    model?: string;
  }): Promise<{
    content: string | null;
    toolCalls: GroqToolCall[];
    model: string;
  }> {
    const config = getEnvConfig();
    const model = options.model ?? config.GROQ_MODEL;
    const startedAt = Date.now();
    let attempts = 1;

    return diagnosticsTracker.trackExternalApiCall(
      {
        provider: 'groq',
        operation: options.operationName,
        getAttemptCount: () => attempts,
      },
      async () => {
        const adapter = this.getAdapter();

        try {
          const completion = await withRetry(
            (attempt) => {
              attempts = attempt;
              return withTimeout(
                () =>
                  adapter.createChatCompletion({
                    model,
                    messages: options.messages,
                    tools: options.tools,
                    tool_choice: options.toolChoice ?? 'auto',
                    temperature: options.temperature ?? 0.1,
                    max_tokens: options.maxTokens ?? 1200,
                  }),
                config.GROQ_TIMEOUT_MS,
                options.operationName,
              );
            },
            {
              maxAttempts: 2,
              baseDelayMs: 250,
              operationName: options.operationName,
              shouldRetry: isRetryableGroqError,
              getRetryDelayMs: extractGroqRetryDelayMs,
            },
          );

          const message = completion.choices[0]?.message;
          const toolCalls = message?.tool_calls ?? [];

          logger.info('Groq tool-selection completion succeeded', {
            operationName: options.operationName,
            model,
            durationMs: Date.now() - startedAt,
            toolCallsCount: toolCalls.length,
            promptTokens: completion.usage?.prompt_tokens,
            completionTokens: completion.usage?.completion_tokens,
          });

          return {
            content: message?.content ?? null,
            toolCalls,
            model,
          };
        } catch (err) {
          if (err instanceof AppError) {
            throw err;
          }
          logger.error('Groq tool-calling request failed', {
        operationName: options.operationName,
        model,
        error: err,
      });
      throw new AppError({
        code: ErrorCode.EXTERNAL_SERVICE_ERROR,
        statusCode: 502,
        message: `Groq tool-calling request failed: ${err instanceof Error ? err.message : String(err)}`,
        cause: err,
      });
    }
      },
    );
  }

  async generateStructuredJson<T>(options: {
    operationName: string;
    systemPrompt: string;
    userPrompt: string;
    schema: ZodType<T, ZodTypeDef, unknown>;
    temperature?: number;
    maxTokens?: number;
    model?: string;
  }): Promise<{ data: T; model: string }> {
    const config = getEnvConfig();
    const model = options.model ?? config.GROQ_MODEL;
    const startedAt = Date.now();
    let attempts = 1;

    return diagnosticsTracker.trackExternalApiCall(
      {
        provider: 'groq',
        operation: options.operationName,
        getAttemptCount: () => attempts,
      },
      async () => {
        const adapter = this.getAdapter();

        let completion: GroqCompletionResponse;
        try {
          completion = await withRetry(
            (attempt) => {
              attempts = attempt;
              return withTimeout(
                () =>
                  adapter.createChatCompletion({
                    model,
                    messages: [
                      {
                        role: 'system',
                        content: `${options.systemPrompt}\n\nYou MUST output a single valid JSON object matching the requested schema. Do not include prose outside JSON.`,
                      },
                      {
                        role: 'user',
                        content: options.userPrompt,
                      },
                    ],
                    temperature: options.temperature ?? 0.1,
                    max_tokens: options.maxTokens ?? 2500,
                    response_format: { type: 'json_object' },
                  }),
                config.GROQ_TIMEOUT_MS,
                options.operationName,
              );
            },
            {
              maxAttempts: 2,
              baseDelayMs: 250,
              operationName: options.operationName,
              shouldRetry: isRetryableGroqError,
              getRetryDelayMs: extractGroqRetryDelayMs,
            },
          );
        } catch (err) {
          if (err instanceof AppError) {
            throw err;
          }
          logger.error('Groq API call failed', {
            operationName: options.operationName,
            model,
            error: err,
          });
          throw new AppError({
            code: ErrorCode.EXTERNAL_SERVICE_ERROR,
            statusCode: 502,
            message: `Groq LLM request failed: ${err instanceof Error ? err.message : String(err)}`,
            cause: err,
          });
        }

        const rawContent = completion.choices[0]?.message?.content;
        if (!rawContent || rawContent.trim().length === 0) {
          throw new AppError({
            code: ErrorCode.BAD_GATEWAY,
            statusCode: 502,
            message: 'Groq LLM returned an empty completion payload',
          });
        }

        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(extractJsonString(rawContent));
        } catch (err) {
          logger.error('Groq LLM returned malformed JSON', {
            operationName: options.operationName,
            model,
            rawPreview: rawContent.slice(0, 300),
            error: err,
          });
          throw new AppError({
            code: ErrorCode.BAD_GATEWAY,
            statusCode: 502,
            message: 'Groq LLM returned malformed JSON output',
            cause: err,
          });
        }

        const validated = options.schema.safeParse(parsedJson);
        if (!validated.success) {
          logger.error('Groq LLM JSON failed Zod schema validation', {
            operationName: options.operationName,
            model,
            issues: validated.error.issues,
          });
          throw new AppError({
            code: ErrorCode.BAD_GATEWAY,
            statusCode: 502,
            message: `Groq LLM output failed schema validation: ${validated.error.issues
              .map((i) => `${i.path.join('.')}: ${i.message}`)
              .join('; ')}`,
          });
        }

        logger.info('Groq structured completion succeeded', {
          operationName: options.operationName,
          model,
          durationMs: Date.now() - startedAt,
          promptTokens: completion.usage?.prompt_tokens,
          completionTokens: completion.usage?.completion_tokens,
        });

        return { data: validated.data, model };
      },
    );
  }

  async generateText(options: {
    operationName: string;
    messages: GroqChatMessage[];
    temperature?: number;
    maxTokens?: number;
    model?: string;
  }): Promise<{ text: string; model: string }> {
    const config = getEnvConfig();
    const model = options.model ?? config.GROQ_MODEL;
    const startedAt = Date.now();
    let attempts = 1;

    return diagnosticsTracker.trackExternalApiCall(
      {
        provider: 'groq',
        operation: options.operationName,
        getAttemptCount: () => attempts,
      },
      async () => {
        const adapter = this.getAdapter();

        try {
          const completion = await withRetry(
            (attempt) => {
              attempts = attempt;
              return withTimeout(
                () =>
                  adapter.createChatCompletion({
                    model,
                    messages: options.messages,
                    temperature: options.temperature ?? 0.2,
                    max_tokens: options.maxTokens ?? 1500,
                    response_format: { type: 'text' },
                  }),
                config.GROQ_TIMEOUT_MS,
                options.operationName,
              );
            },
            {
              maxAttempts: 2,
              baseDelayMs: 250,
              operationName: options.operationName,
              shouldRetry: isRetryableGroqError,
              getRetryDelayMs: extractGroqRetryDelayMs,
            },
          );

          const text = completion.choices[0]?.message?.content?.trim();
          if (!text) {
            throw new AppError({
              code: ErrorCode.BAD_GATEWAY,
              statusCode: 502,
              message: 'Groq LLM returned empty text response',
            });
          }

          logger.info('Groq text completion succeeded', {
            operationName: options.operationName,
            model,
            durationMs: Date.now() - startedAt,
            promptTokens: completion.usage?.prompt_tokens,
            completionTokens: completion.usage?.completion_tokens,
          });

          return { text, model };
        } catch (err) {
          if (err instanceof AppError) {
            throw err;
          }
          logger.error('Groq text completion failed', {
            operationName: options.operationName,
            model,
            error: err,
          });
          throw new AppError({
            code: ErrorCode.EXTERNAL_SERVICE_ERROR,
            statusCode: 502,
            message: `Groq LLM request failed: ${err instanceof Error ? err.message : String(err)}`,
            cause: err,
          });
        }
      },
    );
  }
}

export const groqLlmService = new GroqLlmService();
