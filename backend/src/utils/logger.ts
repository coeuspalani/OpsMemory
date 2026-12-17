import { redactSensitiveText } from '../services/memory/memory-sanitizer';
import { getRequestContext } from './request-context';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LOG_LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface LogMetadata {
  [key: string]: unknown;
}

export interface ErrorLogSinkEvent {
  level: 'warn' | 'error';
  component: string;
  message: string;
  errorCode: string | null;
  requestId: string;
  traceId: string;
  incidentId: string | null;
  investigationId: string | null;
  conversationId: string | null;
  timestamp: string;
}

type ErrorLogSink = (event: ErrorLogSinkEvent) => void;
let errorLogSink: ErrorLogSink | null = null;

export function registerErrorLogSink(sink: ErrorLogSink | null): void {
  errorLogSink = sink;
}

const SENSITIVE_LOG_KEY_PATTERN =
  /^(password|passwd|pwd|secret|api_?key|apikey|token|access_?token|refresh_?token|authorization|cookie|credential|rawprompt|prompt|raw_?logs)$/i;

function sanitizeLogValue(value: unknown, depth = 0): unknown {
  if (depth > 4) {
    return '[TRUNCATED]';
  }
  if (typeof value === 'string') {
    const redacted = redactSensitiveText(value).sanitized;
    return redacted.length > 600 ? `${redacted.slice(0, 600)}...[TRUNCATED]` : redacted;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeLogValue(item, depth + 1));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_LOG_KEY_PATTERN.test(k)) {
        out[k] = '[REDACTED]';
      } else if (v !== undefined) {
        out[k] = sanitizeLogValue(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

function serializeError(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    const maybeCode =
      'code' in err && typeof err.code === 'string' ? err.code : undefined;
    return {
      name: err.name,
      ...(maybeCode ? { code: maybeCode } : {}),
      message: redactSensitiveText(err.message).sanitized,
      stack: err.stack
        ? redactSensitiveText(err.stack.split('\n').slice(0, 5).join('\n')).sanitized
        : undefined,
    };
  }
  return { rawError: redactSensitiveText(String(err)).sanitized };
}

export class StructuredLogger {
  private readonly serviceName: string;
  private readonly minLevel: LogLevel;

  constructor(
    serviceName = process.env.SERVICE_NAME || 'opsmemory-backend',
    minLevel?: LogLevel,
  ) {
    this.serviceName = serviceName;
    const envLevel = (process.env.LOG_LEVEL as LogLevel | undefined) || 'info';
    this.minLevel = minLevel ?? (envLevel in LOG_LEVEL_PRIORITY ? envLevel : 'info');
  }

  private shouldLog(level: LogLevel): boolean {
    return LOG_LEVEL_PRIORITY[level] >= LOG_LEVEL_PRIORITY[this.minLevel];
  }

  private emit(level: LogLevel, message: string, meta?: LogMetadata): void {
    if (!this.shouldLog(level)) {
      return;
    }

    const ctx = getRequestContext();
    const cleanMessage = redactSensitiveText(message).sanitized;
    const timestamp = new Date().toISOString();

    const record: Record<string, unknown> = {
      timestamp,
      level,
      service: this.serviceName,
      message: cleanMessage,
    };

    if (ctx?.requestId) record.requestId = ctx.requestId;
    if (ctx?.traceId) record.traceId = ctx.traceId;
    if (ctx?.spanId) record.spanId = ctx.spanId;
    if (ctx?.tenantId) record.tenantId = ctx.tenantId;
    if (ctx?.incidentId) record.incidentId = ctx.incidentId;
    if (ctx?.investigationId) record.investigationId = ctx.investigationId;
    if (ctx?.conversationId) record.conversationId = ctx.conversationId;

    let extractedErrorCode: string | null = null;

    if (meta) {
      for (const [key, value] of Object.entries(meta)) {
        if (key === 'error' && value !== undefined) {
          const serialized = serializeError(value);
          record.error = serialized;
          if (typeof serialized.code === 'string') {
            extractedErrorCode = serialized.code;
          }
        } else if (SENSITIVE_LOG_KEY_PATTERN.test(key)) {
          record[key] = '[REDACTED]';
        } else if (value !== undefined) {
          if (key === 'errorCode' && typeof value === 'string') {
            extractedErrorCode = value;
          }
          record[key] = sanitizeLogValue(value);
        }
      }
    }

    const line = JSON.stringify(record);
    if (level === 'error' || level === 'warn') {
      process.stderr.write(`${line}\n`);
    } else {
      process.stdout.write(`${line}\n`);
    }

    if (level === 'error' && errorLogSink) {
      const errDetail =
        record.error &&
        typeof record.error === 'object' &&
        'message' in record.error &&
        typeof record.error.message === 'string'
          ? `: ${record.error.message}`
          : '';

      errorLogSink({
        level,
        component:
          (typeof meta?.operationName === 'string' && meta.operationName) ||
          (typeof meta?.agentName === 'string' && meta.agentName) ||
          (typeof meta?.path === 'string' && meta.path) ||
          this.serviceName,
        message: `${cleanMessage}${errDetail}`,
        errorCode: extractedErrorCode,
        requestId: ctx?.requestId ?? 'system',
        traceId: ctx?.traceId ?? 'none',
        incidentId:
          (typeof meta?.incidentId === 'string' ? meta.incidentId : undefined) ??
          ctx?.incidentId ??
          null,
        investigationId:
          (typeof meta?.investigationId === 'string'
            ? meta.investigationId
            : undefined) ??
          ctx?.investigationId ??
          null,
        conversationId:
          (typeof meta?.conversationId === 'string'
            ? meta.conversationId
            : undefined) ??
          ctx?.conversationId ??
          null,
        timestamp,
      });
    }
  }

  debug(message: string, meta?: LogMetadata): void {
    this.emit('debug', message, meta);
  }

  info(message: string, meta?: LogMetadata): void {
    this.emit('info', message, meta);
  }

  warn(message: string, meta?: LogMetadata): void {
    this.emit('warn', message, meta);
  }

  error(message: string, meta?: LogMetadata): void {
    this.emit('error', message, meta);
  }
}

export const logger = new StructuredLogger();
