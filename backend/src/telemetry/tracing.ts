import { SpanStatusCode, trace } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  ReadableSpan,
  SimpleSpanProcessor,
  SpanExporter,
} from '@opentelemetry/sdk-trace-base';
import { TraceSpanRecord } from '@opsmemory/shared';
import { redactSensitiveText } from '../services/memory/memory-sanitizer';
import { getRequestContext, setTraceContext } from '../utils/request-context';

const MAX_RETAINED_SPANS = 300;
const recentSpansBuffer: TraceSpanRecord[] = [];

function hrTimeToIso(hrTime: [number, number]): string {
  const ms = hrTime[0] * 1000 + Math.floor(hrTime[1] / 1_000_000);
  return new Date(ms).toISOString();
}

function hrTimeDiffMs(start: [number, number], end: [number, number]): number {
  const secDiff = end[0] - start[0];
  const nanoDiff = end[1] - start[1];
  return Math.max(0, Math.round((secDiff * 1000 + nanoDiff / 1_000_000) * 100) / 100);
}

class InMemorySanitizedSpanExporter implements SpanExporter {
  export(
    spans: ReadableSpan[],
    resultCallback: (result: { code: number }) => void,
  ): void {
    for (const span of spans) {
      const ctx = span.spanContext();
      const sanitizedAttrs: Record<string, string | number | boolean> = {};

      for (const [k, v] of Object.entries(span.attributes)) {
        if (typeof v === 'string') {
          sanitizedAttrs[k] = redactSensitiveText(v).sanitized.slice(0, 200);
        } else if (typeof v === 'number' || typeof v === 'boolean') {
          sanitizedAttrs[k] = v;
        }
      }

      recentSpansBuffer.unshift({
        traceId: ctx.traceId,
        spanId: ctx.spanId,
        parentSpanId: span.parentSpanId ?? null,
        name: span.name,
        status: span.status.code === SpanStatusCode.ERROR ? 'ERROR' : 'OK',
        durationMs: hrTimeDiffMs(span.startTime, span.endTime),
        startTime: hrTimeToIso(span.startTime),
        endTime: hrTimeToIso(span.endTime),
        attributes: sanitizedAttrs,
      });
    }

    if (recentSpansBuffer.length > MAX_RETAINED_SPANS) {
      recentSpansBuffer.length = MAX_RETAINED_SPANS;
    }

    resultCallback({ code: 0 });
  }

  async shutdown(): Promise<void> {
    // No external socket to flush
  }
}

let initialized = false;

export function ensureTracingInitialized(): void {
  if (initialized) {
    return;
  }
  const provider = new BasicTracerProvider();
  provider.addSpanProcessor(new SimpleSpanProcessor(new InMemorySanitizedSpanExporter()));
  provider.register();
  initialized = true;
}

export async function withOtelSpan<T>(
  name: string,
  attributes: Record<string, string | number | boolean | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  ensureTracingInitialized();
  const tracer = trace.getTracer('opsmemory-backend');
  const reqCtx = getRequestContext();

  return tracer.startActiveSpan(name, async (span) => {
    const spanCtx = span.spanContext();
    setTraceContext(spanCtx.traceId, spanCtx.spanId);

    if (reqCtx?.requestId) span.setAttribute('opsmemory.request_id', reqCtx.requestId);
    if (reqCtx?.incidentId) span.setAttribute('opsmemory.incident_id', reqCtx.incidentId);
    if (reqCtx?.investigationId) {
      span.setAttribute('opsmemory.investigation_id', reqCtx.investigationId);
    }
    if (reqCtx?.conversationId) {
      span.setAttribute('opsmemory.conversation_id', reqCtx.conversationId);
    }

    for (const [k, v] of Object.entries(attributes)) {
      if (v !== undefined) {
        span.setAttribute(
          k,
          typeof v === 'string' ? redactSensitiveText(v).sanitized.slice(0, 200) : v,
        );
      }
    }

    try {
      const result = await fn();
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (err) {
      span.recordException(err instanceof Error ? err : new Error(String(err)));
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: err instanceof Error ? redactSensitiveText(err.message).sanitized : String(err),
      });
      throw err;
    } finally {
      span.end();
    }
  });
}

export function getRecentTraceSpans(filter?: {
  incidentId?: string;
  investigationId?: string;
  conversationId?: string;
  requestId?: string;
  since?: string;
  limit?: number;
}): TraceSpanRecord[] {
  const limit = filter?.limit ?? 50;
  const sinceMs = filter?.since ? Date.parse(filter.since) : NaN;
  return recentSpansBuffer
    .filter((span) => {
      if (Number.isFinite(sinceMs) && Date.parse(span.startTime) < sinceMs) {
        return false;
      }
      if (filter?.requestId && span.attributes['opsmemory.request_id'] !== filter.requestId) {
        return false;
      }
      if (filter?.incidentId && span.attributes['opsmemory.incident_id'] !== filter.incidentId) {
        return false;
      }
      if (
        filter?.investigationId &&
        span.attributes['opsmemory.investigation_id'] !== filter.investigationId
      ) {
        return false;
      }
      if (
        filter?.conversationId &&
        span.attributes['opsmemory.conversation_id'] !== filter.conversationId
      ) {
        return false;
      }
      return true;
    })
    .slice(0, limit);
}

export function clearTraceSpansBuffer(): void {
  recentSpansBuffer.length = 0;
}
