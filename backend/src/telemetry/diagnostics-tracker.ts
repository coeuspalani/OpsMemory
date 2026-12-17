import { randomUUID } from 'crypto';
import {
  AgentExecutionRecord,
  AgentOutputStatus,
  ApplicationErrorRecord,
  DeveloperDiagnosticsSearchFilter,
  ErrorCode,
  ExternalApiCallRecord,
  ExternalProvider,
  FailedChatbotRequestDetail,
  FailedInvestigationDetail,
  ProviderLatencySummary,
} from '@opsmemory/shared';
import { queryDatabase } from '../db/pool';
import { redactSensitiveText } from '../services/memory/memory-sanitizer';
import { AppError } from '../utils/app-error';
import { ErrorLogSinkEvent, registerErrorLogSink } from '../utils/logger';
import { getRequestContext } from '../utils/request-context';
import { getRecentTraceSpans, withOtelSpan } from './tracing';

const MAX_BUFFER_ITEMS = 250;

function extractErrorDetails(err: unknown): {
  errorCode: string;
  httpStatus: number | null;
  timedOut: boolean;
  message: string;
} {
  if (err instanceof AppError) {
    return {
      errorCode: err.code,
      httpStatus: err.statusCode,
      timedOut: err.code === ErrorCode.TIMEOUT_ERROR,
      message: redactSensitiveText(err.message).sanitized.slice(0, 300),
    };
  }

  const rawMsg = err instanceof Error ? err.message : String(err);
  const timedOut =
    (err instanceof Error && err.name === 'AbortError') ||
    /timed?\s*out/i.test(rawMsg);

  const httpStatus =
    err && typeof err === 'object' && 'status' in err && typeof err.status === 'number'
      ? err.status
      : err &&
          typeof err === 'object' &&
          'statusCode' in err &&
          typeof err.statusCode === 'number'
        ? err.statusCode
        : null;

  return {
    errorCode: timedOut ? ErrorCode.TIMEOUT_ERROR : ErrorCode.EXTERNAL_SERVICE_ERROR,
    httpStatus,
    timedOut,
    message: redactSensitiveText(rawMsg).sanitized.slice(0, 300),
  };
}

function isValidUuid(value: string | null | undefined): value is string {
  if (!value) return false;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value,
  );
}

export class DiagnosticsTracker {
  private readonly agentExecutions: AgentExecutionRecord[] = [];
  private readonly externalApiCalls: ExternalApiCallRecord[] = [];
  private readonly applicationErrors: ApplicationErrorRecord[] = [];

  constructor() {
    registerErrorLogSink((event) => {
      this.recordErrorEvent(event);
    });
  }

  private pushBounded<T>(buffer: T[], item: T): void {
    buffer.unshift(item);
    if (buffer.length > MAX_BUFFER_ITEMS) {
      buffer.length = MAX_BUFFER_ITEMS;
    }
  }

  private shouldPersistToDb(): boolean {
    return process.env.NODE_ENV !== 'test' && Boolean(process.env.DATABASE_URL);
  }

  recordErrorEvent(event: ErrorLogSinkEvent): void {
    const record: ApplicationErrorRecord = {
      id: randomUUID(),
      level: event.level,
      component: event.component,
      message: redactSensitiveText(event.message).sanitized.slice(0, 400),
      errorCode: event.errorCode,
      requestId: event.requestId,
      traceId: event.traceId,
      incidentId: event.incidentId,
      investigationId: event.investigationId,
      conversationId: event.conversationId,
      timestamp: event.timestamp,
    };

    this.pushBounded(this.applicationErrors, record);

    if (this.shouldPersistToDb()) {
      void queryDatabase(
        `
          INSERT INTO application_errors (
            id, level, component, message, error_code,
            request_id, trace_id, incident_id, investigation_id, conversation_id
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8::uuid, $9::uuid, $10::uuid)
        `,
        [
          record.id,
          record.level,
          record.component,
          record.message,
          record.errorCode,
          record.requestId,
          record.traceId,
          isValidUuid(record.incidentId) ? record.incidentId : null,
          isValidUuid(record.investigationId) ? record.investigationId : null,
          isValidUuid(record.conversationId) ? record.conversationId : null,
        ],
      ).catch(() => {
        // Best-effort telemetry persistence must never crash request handling
      });
    }
  }

  async trackAgentExecution<T>(
    meta: {
      agentName: string;
      operation: string;
      inputReference: string;
      incidentId?: string | null;
      investigationId?: string | null;
      conversationId?: string | null;
      classifyResult?: (result: T) => {
        outputStatus: AgentOutputStatus;
        errorCode?: string | null;
        errorMessage?: string | null;
      };
    },
    fn: () => Promise<T>,
  ): Promise<T> {
    const startedMs = Date.now();
    const startedAt = new Date(startedMs).toISOString();
    const sanitizedInputRef = redactSensitiveText(meta.inputReference).sanitized.slice(0, 160);

    return withOtelSpan(
      `agent.${meta.agentName}.${meta.operation}`,
      {
        'opsmemory.agent_name': meta.agentName,
        'opsmemory.operation': meta.operation,
        'opsmemory.input_ref': sanitizedInputRef,
      },
      async () => {
        const ctx = getRequestContext();
        const requestId = ctx?.requestId ?? 'system';
        const traceId = ctx?.traceId ?? 'none';
        const incidentId = meta.incidentId ?? ctx?.incidentId ?? null;
        const investigationId = meta.investigationId ?? ctx?.investigationId ?? null;
        const conversationId = meta.conversationId ?? ctx?.conversationId ?? null;

        let outputStatus: AgentOutputStatus = 'SUCCEEDED';
        let errorCode: string | null = null;
        let errorMessage: string | null = null;

        try {
          const result = await fn();
          if (meta.classifyResult) {
            const classified = meta.classifyResult(result);
            outputStatus = classified.outputStatus;
            errorCode = classified.errorCode ?? null;
            errorMessage = classified.errorMessage
              ? redactSensitiveText(classified.errorMessage).sanitized.slice(0, 300)
              : null;
          }
          return result;
        } catch (err) {
          outputStatus = 'FAILED';
          const details = extractErrorDetails(err);
          errorCode = details.errorCode;
          errorMessage = details.message;
          throw err;
        } finally {
          const endedMs = Date.now();
          const latestCtx = getRequestContext();
          const record: AgentExecutionRecord = {
            id: randomUUID(),
            agentName: meta.agentName,
            operation: meta.operation,
            inputReference: sanitizedInputRef,
            outputStatus,
            startedAt,
            endedAt: new Date(endedMs).toISOString(),
            durationMs: Math.max(0, endedMs - startedMs),
            requestId: latestCtx?.requestId ?? requestId,
            traceId: latestCtx?.traceId ?? traceId,
            incidentId: meta.incidentId ?? latestCtx?.incidentId ?? incidentId,
            investigationId: meta.investigationId ?? latestCtx?.investigationId ?? investigationId,
            conversationId: meta.conversationId ?? latestCtx?.conversationId ?? conversationId,
            errorCode,
            errorMessage,
          };

          this.pushBounded(this.agentExecutions, record);

          if (this.shouldPersistToDb()) {
            void queryDatabase(
              `
                INSERT INTO agent_executions (
                  id, agent_name, operation, input_reference, output_status,
                  started_at, ended_at, duration_ms, request_id, trace_id,
                  incident_id, investigation_id, conversation_id, error_code, error_message
                )
                VALUES (
                  $1, $2, $3, $4, $5,
                  $6::timestamptz, $7::timestamptz, $8, $9, $10,
                  $11::uuid, $12::uuid, $13::uuid, $14, $15
                )
              `,
              [
                record.id,
                record.agentName,
                record.operation,
                record.inputReference,
                record.outputStatus,
                record.startedAt,
                record.endedAt,
                record.durationMs,
                record.requestId,
                record.traceId,
                isValidUuid(record.incidentId) ? record.incidentId : null,
                isValidUuid(record.investigationId) ? record.investigationId : null,
                isValidUuid(record.conversationId) ? record.conversationId : null,
                record.errorCode,
                record.errorMessage,
              ],
            ).catch(() => {});
          }
        }
      },
    );
  }

  async trackExternalApiCall<T>(
    meta: {
      provider: ExternalProvider;
      operation: string;
      getAttemptCount?: () => number;
    },
    fn: () => Promise<T>,
  ): Promise<T> {
    const startedMs = Date.now();

    return withOtelSpan(
      `external.${meta.provider}.${meta.operation}`,
      {
        'opsmemory.provider': meta.provider,
        'opsmemory.operation': meta.operation,
      },
      async () => {
        const ctx = getRequestContext();
        const requestId = ctx?.requestId ?? 'system';
        const traceId = ctx?.traceId ?? 'none';
        const incidentId = ctx?.incidentId ?? null;
        const investigationId = ctx?.investigationId ?? null;
        const conversationId = ctx?.conversationId ?? null;

        let status: 'ok' | 'timeout' | 'error' = 'ok';
        let httpStatus: number | null = 200;
        let timedOut = false;
        let errorCode: string | null = null;
        let errorMessage: string | null = null;

        try {
          return await fn();
        } catch (err) {
          const details = extractErrorDetails(err);
          timedOut = details.timedOut;
          status = timedOut ? 'timeout' : 'error';
          httpStatus = details.httpStatus;
          errorCode = details.errorCode;
          errorMessage = details.message;
          throw err;
        } finally {
          const durationMs = Math.max(0, Date.now() - startedMs);
          const record: ExternalApiCallRecord = {
            id: randomUUID(),
            provider: meta.provider,
            operation: meta.operation,
            status,
            httpStatus,
            durationMs,
            attemptCount: Math.max(1, meta.getAttemptCount?.() ?? 1),
            timedOut,
            requestId,
            traceId,
            incidentId,
            investigationId,
            conversationId,
            errorCode,
            errorMessage,
            timestamp: new Date().toISOString(),
          };

          this.pushBounded(this.externalApiCalls, record);

          if (this.shouldPersistToDb()) {
            void queryDatabase(
              `
                INSERT INTO external_api_calls (
                  id, provider, operation, status, http_status, duration_ms,
                  attempt_count, timed_out, request_id, trace_id,
                  incident_id, investigation_id, conversation_id, error_code, error_message
                )
                VALUES (
                  $1, $2, $3, $4, $5, $6,
                  $7, $8, $9, $10,
                  $11::uuid, $12::uuid, $13::uuid, $14, $15
                )
              `,
              [
                record.id,
                record.provider,
                record.operation,
                record.status,
                record.httpStatus,
                record.durationMs,
                record.attemptCount,
                record.timedOut,
                record.requestId,
                record.traceId,
                isValidUuid(record.incidentId) ? record.incidentId : null,
                isValidUuid(record.investigationId) ? record.investigationId : null,
                isValidUuid(record.conversationId) ? record.conversationId : null,
                record.errorCode,
                record.errorMessage,
              ],
            ).catch(() => {});
          }
        }
      },
    );
  }

  private matchesFilter(
    item: {
      requestId: string;
      incidentId: string | null;
      investigationId: string | null;
      conversationId: string | null;
      timestamp?: string;
      startedAt?: string;
    },
    filter: DeveloperDiagnosticsSearchFilter,
  ): boolean {
    if (filter.requestId && item.requestId !== filter.requestId) return false;
    if (filter.incidentId && item.incidentId !== filter.incidentId) return false;
    if (filter.investigationId && item.investigationId !== filter.investigationId) {
      return false;
    }
    if (filter.conversationId && item.conversationId !== filter.conversationId) {
      return false;
    }
    if (filter.since) {
      const sinceMs = Date.parse(filter.since);
      const ts = item.timestamp ?? item.startedAt;
      const itemMs = ts ? Date.parse(ts) : NaN;
      if (Number.isFinite(sinceMs) && Number.isFinite(itemMs) && itemMs < sinceMs) {
        return false;
      }
    }
    return true;
  }

  private computeLatencySummaries(
    calls: ExternalApiCallRecord[],
  ): ProviderLatencySummary[] {
    const providers: ExternalProvider[] = [
      'groq',
      'hindsight',
      'prometheus',
      'loki',
      'postgresql',
    ];

    return providers.map((provider) => {
      const subset = calls.filter((c) => c.provider === provider);
      if (subset.length === 0) {
        return {
          provider,
          totalCalls: 0,
          avgDurationMs: 0,
          p95DurationMs: 0,
          errorCount: 0,
          timeoutCount: 0,
        };
      }

      const durations = subset.map((s) => s.durationMs).sort((a, b) => a - b);
      const sum = durations.reduce((acc, d) => acc + d, 0);
      const p95Idx = Math.min(
        durations.length - 1,
        Math.floor(durations.length * 0.95),
      );

      return {
        provider,
        totalCalls: subset.length,
        avgDurationMs: Math.round(sum / subset.length),
        p95DurationMs: durations[p95Idx] ?? 0,
        errorCount: subset.filter((s) => s.status !== 'ok').length,
        timeoutCount: subset.filter((s) => s.timedOut).length,
      };
    });
  }

  async getDeveloperSnapshot(
    filter: DeveloperDiagnosticsSearchFilter = {},
  ): Promise<{
    agentExecutions: AgentExecutionRecord[];
    externalApiCalls: ExternalApiCallRecord[];
    externalApiLatency: ProviderLatencySummary[];
    applicationErrors: ApplicationErrorRecord[];
    providerFailures: {
      groq: ExternalApiCallRecord[];
      hindsight: ExternalApiCallRecord[];
      prometheus: ExternalApiCallRecord[];
      loki: ExternalApiCallRecord[];
    };
    failedInvestigations: FailedInvestigationDetail[];
    failedChatbotRequests: FailedChatbotRequestDetail[];
    traceSpans: ReturnType<typeof getRecentTraceSpans>;
  }> {
    const limit = Math.min(100, Math.max(1, filter.limit ?? 50));

    // Merge DB-persisted telemetry (if DB available) with in-memory buffer
    const dbAgentExecs = await this.queryDbAgentExecutions(filter, limit);
    const dbApiCalls = await this.queryDbExternalApiCalls(filter, limit);
    const dbAppErrors = await this.queryDbApplicationErrors(filter, limit);

    const agentMap = new Map<string, AgentExecutionRecord>();
    for (const r of [
      ...this.agentExecutions.filter((i) => this.matchesFilter(i, filter)),
      ...dbAgentExecs,
    ]) {
      if (!agentMap.has(r.id)) agentMap.set(r.id, r);
    }

    const apiMap = new Map<string, ExternalApiCallRecord>();
    for (const r of [
      ...this.externalApiCalls.filter((i) => this.matchesFilter(i, filter)),
      ...dbApiCalls,
    ]) {
      if (!apiMap.has(r.id)) apiMap.set(r.id, r);
    }

    const errMap = new Map<string, ApplicationErrorRecord>();
    for (const r of [
      ...this.applicationErrors.filter((i) => this.matchesFilter(i, filter)),
      ...dbAppErrors,
    ]) {
      if (!errMap.has(r.id)) errMap.set(r.id, r);
    }

    const agentExecutions = Array.from(agentMap.values())
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, limit);

    const externalApiCalls = Array.from(apiMap.values())
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
      .slice(0, limit);

    const applicationErrors = Array.from(errMap.values())
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
      .slice(0, limit);

    const failedCalls = externalApiCalls.filter((c) => c.status !== 'ok');

    const [failedInvestigations, failedChatbotRequests] = await Promise.all([
      this.queryFailedInvestigations(filter, limit),
      this.queryFailedChatbotRequests(filter, limit),
    ]);

    // Derive failed investigations & chatbot requests from in-memory telemetry if DB unavailable
    if (failedInvestigations.length === 0) {
      const byInvestigationId = new Map<string, FailedInvestigationDetail>();
      // Iterate chronologically (oldest -> newest) so failingStage reflects the earliest failing stage
      for (const exec of [...agentExecutions].reverse()) {
        if (
          (exec.outputStatus === 'FAILED' || exec.outputStatus === 'DEGRADED') &&
          exec.investigationId
        ) {
          const existing = byInvestigationId.get(exec.investigationId);
          if (!existing) {
            byInvestigationId.set(exec.investigationId, {
              id: exec.investigationId,
              incidentId: exec.incidentId ?? 'unknown',
              status: exec.outputStatus,
              failingStage: `${exec.agentName}.${exec.operation}`,
              failingErrorCode: exec.errorCode,
              degradedStages: [exec.agentName],
              failureMessages: exec.errorMessage ? [exec.errorMessage] : [],
              durationMs: exec.durationMs,
              createdAt: exec.startedAt,
            });
          } else {
            if (
              (!existing.failingStage ||
                existing.failingStage.startsWith('orchestrator.')) &&
              exec.agentName !== 'orchestrator'
            ) {
              existing.failingStage = `${exec.agentName}.${exec.operation}`;
              existing.failingErrorCode = exec.errorCode ?? existing.failingErrorCode;
            }
            if (!existing.degradedStages.includes(exec.agentName)) {
              existing.degradedStages.push(exec.agentName);
            }
            if (exec.errorMessage && !existing.failureMessages.includes(exec.errorMessage)) {
              existing.failureMessages.push(exec.errorMessage);
            }
            if (exec.outputStatus === 'FAILED') {
              existing.status = 'FAILED';
            }
          }
        }
      }
      failedInvestigations.push(...Array.from(byInvestigationId.values()).reverse());
    }

    if (failedChatbotRequests.length === 0) {
      for (const exec of agentExecutions) {
        if (
          (exec.outputStatus === 'FAILED' || exec.outputStatus === 'DEGRADED') &&
          exec.conversationId
        ) {
          failedChatbotRequests.push({
            id: exec.id,
            conversationId: exec.conversationId,
            incidentId: exec.incidentId,
            investigationId: exec.investigationId,
            requestId: exec.requestId,
            degradedSources: [exec.agentName, ...(exec.errorCode ? [exec.errorCode] : [])],
            summary: exec.errorMessage ?? `${exec.agentName}.${exec.operation} ${exec.outputStatus}`,
            createdAt: exec.startedAt,
          });
        }
      }
    }

    return {
      agentExecutions,
      externalApiCalls,
      externalApiLatency: this.computeLatencySummaries(externalApiCalls),
      applicationErrors,
      providerFailures: {
        groq: failedCalls.filter((c) => c.provider === 'groq'),
        hindsight: failedCalls.filter((c) => c.provider === 'hindsight'),
        prometheus: failedCalls.filter((c) => c.provider === 'prometheus'),
        loki: failedCalls.filter((c) => c.provider === 'loki'),
      },
      failedInvestigations,
      failedChatbotRequests,
      traceSpans: getRecentTraceSpans({ ...filter, limit }),
    };
  }

  clearInMemoryBuffers(): void {
    this.agentExecutions.length = 0;
    this.externalApiCalls.length = 0;
    this.applicationErrors.length = 0;
  }

  private buildSqlWhere(
    filter: DeveloperDiagnosticsSearchFilter,
    alias = '',
  ): { where: string; params: unknown[] } {
    const prefix = alias ? `${alias}.` : '';
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter.requestId) {
      params.push(filter.requestId);
      clauses.push(`${prefix}request_id = $${params.length}`);
    }
    if (filter.incidentId && isValidUuid(filter.incidentId)) {
      params.push(filter.incidentId);
      clauses.push(`${prefix}incident_id = $${params.length}::uuid`);
    }
    if (filter.investigationId && isValidUuid(filter.investigationId)) {
      params.push(filter.investigationId);
      clauses.push(`${prefix}investigation_id = $${params.length}::uuid`);
    }
    if (filter.conversationId && isValidUuid(filter.conversationId)) {
      params.push(filter.conversationId);
      clauses.push(`${prefix}conversation_id = $${params.length}::uuid`);
    }
    if (filter.since && !Number.isNaN(Date.parse(filter.since))) {
      params.push(filter.since);
      clauses.push(`${prefix}created_at >= $${params.length}::timestamptz`);
    }

    return {
      where: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
      params,
    };
  }

  private async queryDbAgentExecutions(
    filter: DeveloperDiagnosticsSearchFilter,
    limit: number,
  ): Promise<AgentExecutionRecord[]> {
    if (!this.shouldPersistToDb()) return [];
    const { where, params } = this.buildSqlWhere(filter);
    params.push(limit);

    try {
      const res = await queryDatabase<{
        id: string;
        agent_name: string;
        operation: string;
        input_reference: string;
        output_status: AgentOutputStatus;
        started_at: Date;
        ended_at: Date;
        duration_ms: number;
        request_id: string;
        trace_id: string;
        incident_id: string | null;
        investigation_id: string | null;
        conversation_id: string | null;
        error_code: string | null;
        error_message: string | null;
      }>(
        `
          SELECT * FROM agent_executions
          ${where}
          ORDER BY started_at DESC
          LIMIT $${params.length}
        `,
        params,
      );

      return res.rows.map((r) => ({
        id: r.id,
        agentName: r.agent_name,
        operation: r.operation,
        inputReference: r.input_reference,
        outputStatus: r.output_status,
        startedAt: r.started_at.toISOString(),
        endedAt: r.ended_at.toISOString(),
        durationMs: r.duration_ms,
        requestId: r.request_id,
        traceId: r.trace_id,
        incidentId: r.incident_id,
        investigationId: r.investigation_id,
        conversationId: r.conversation_id,
        errorCode: r.error_code,
        errorMessage: r.error_message,
      }));
    } catch {
      return [];
    }
  }

  private async queryDbExternalApiCalls(
    filter: DeveloperDiagnosticsSearchFilter,
    limit: number,
  ): Promise<ExternalApiCallRecord[]> {
    if (!this.shouldPersistToDb()) return [];
    const { where, params } = this.buildSqlWhere(filter);
    params.push(limit);

    try {
      const res = await queryDatabase<{
        id: string;
        provider: ExternalProvider;
        operation: string;
        status: 'ok' | 'timeout' | 'error';
        http_status: number | null;
        duration_ms: number;
        attempt_count: number;
        timed_out: boolean;
        request_id: string;
        trace_id: string;
        incident_id: string | null;
        investigation_id: string | null;
        conversation_id: string | null;
        error_code: string | null;
        error_message: string | null;
        created_at: Date;
      }>(
        `
          SELECT * FROM external_api_calls
          ${where}
          ORDER BY created_at DESC
          LIMIT $${params.length}
        `,
        params,
      );

      return res.rows.map((r) => ({
        id: r.id,
        provider: r.provider,
        operation: r.operation,
        status: r.status,
        httpStatus: r.http_status,
        durationMs: r.duration_ms,
        attemptCount: r.attempt_count,
        timedOut: r.timed_out,
        requestId: r.request_id,
        traceId: r.trace_id,
        incidentId: r.incident_id,
        investigationId: r.investigation_id,
        conversationId: r.conversation_id,
        errorCode: r.error_code,
        errorMessage: r.error_message,
        timestamp: r.created_at.toISOString(),
      }));
    } catch {
      return [];
    }
  }

  private async queryDbApplicationErrors(
    filter: DeveloperDiagnosticsSearchFilter,
    limit: number,
  ): Promise<ApplicationErrorRecord[]> {
    if (!this.shouldPersistToDb()) return [];
    const { where, params } = this.buildSqlWhere(filter);
    params.push(limit);

    try {
      const res = await queryDatabase<{
        id: string;
        level: 'warn' | 'error';
        component: string;
        message: string;
        error_code: string | null;
        request_id: string;
        trace_id: string;
        incident_id: string | null;
        investigation_id: string | null;
        conversation_id: string | null;
        created_at: Date;
      }>(
        `
          SELECT * FROM application_errors
          ${where}
          ORDER BY created_at DESC
          LIMIT $${params.length}
        `,
        params,
      );

      return res.rows.map((r) => ({
        id: r.id,
        level: r.level,
        component: r.component,
        message: r.message,
        errorCode: r.error_code,
        requestId: r.request_id,
        traceId: r.trace_id,
        incidentId: r.incident_id,
        investigationId: r.investigation_id,
        conversationId: r.conversation_id,
        timestamp: r.created_at.toISOString(),
      }));
    } catch {
      return [];
    }
  }

  private async queryFailedInvestigations(
    filter: DeveloperDiagnosticsSearchFilter,
    limit: number,
  ): Promise<FailedInvestigationDetail[]> {
    if (!this.shouldPersistToDb()) return [];
    const conditions = [
      `(i.status = 'FAILED' OR jsonb_array_length(i.degraded_stages) > 0)`,
    ];
    const params: unknown[] = [];

    if (filter.incidentId && isValidUuid(filter.incidentId)) {
      params.push(filter.incidentId);
      conditions.push(`i.incident_id = $${params.length}::uuid`);
    }
    if (filter.investigationId && isValidUuid(filter.investigationId)) {
      params.push(filter.investigationId);
      conditions.push(`i.id = $${params.length}::uuid`);
    }
    if (filter.since && !Number.isNaN(Date.parse(filter.since))) {
      params.push(filter.since);
      conditions.push(`i.created_at >= $${params.length}::timestamptz`);
    }
    params.push(limit);

    try {
      const res = await queryDatabase<{
        id: string;
        incident_id: string;
        status: string;
        degraded_stages: string[];
        failure_messages: string[];
        duration_ms: number | null;
        created_at: Date;
        failing_stage: string | null;
      }>(
        `
          SELECT
            i.id,
            i.incident_id,
            i.status,
            i.degraded_stages,
            i.failure_messages,
            i.duration_ms,
            i.created_at,
            (
              SELECT s.step_type
              FROM investigation_steps s
              WHERE s.investigation_id = i.id AND s.status IN ('FAILED', 'DEGRADED')
              ORDER BY s.created_at ASC
              LIMIT 1
            ) AS failing_stage
          FROM investigations i
          WHERE ${conditions.join(' AND ')}
          ORDER BY i.created_at DESC
          LIMIT $${params.length}
        `,
        params,
      );

      return res.rows.map((r) => ({
        id: r.id,
        incidentId: r.incident_id,
        status: r.status,
        failingStage: r.failing_stage ?? r.degraded_stages?.[0] ?? null,
        failingErrorCode: null,
        degradedStages: r.degraded_stages ?? [],
        failureMessages: (r.failure_messages ?? []).map(
          (m) => redactSensitiveText(m).sanitized,
        ),
        durationMs: r.duration_ms,
        createdAt: r.created_at.toISOString(),
      }));
    } catch {
      return [];
    }
  }

  private async queryFailedChatbotRequests(
    filter: DeveloperDiagnosticsSearchFilter,
    limit: number,
  ): Promise<FailedChatbotRequestDetail[]> {
    if (!this.shouldPersistToDb()) return [];
    const conditions = [
      `m.role = 'ASSISTANT'`,
      `jsonb_array_length(COALESCE(m.metadata->'degradedSources', '[]'::jsonb)) > 0`,
    ];
    const params: unknown[] = [];

    if (filter.conversationId && isValidUuid(filter.conversationId)) {
      params.push(filter.conversationId);
      conditions.push(`m.conversation_id = $${params.length}::uuid`);
    }
    if (filter.incidentId && isValidUuid(filter.incidentId)) {
      params.push(filter.incidentId);
      conditions.push(`m.incident_id = $${params.length}::uuid`);
    }
    if (filter.investigationId && isValidUuid(filter.investigationId)) {
      params.push(filter.investigationId);
      conditions.push(`m.investigation_id = $${params.length}::uuid`);
    }
    if (filter.since && !Number.isNaN(Date.parse(filter.since))) {
      params.push(filter.since);
      conditions.push(`m.created_at >= $${params.length}::timestamptz`);
    }
    params.push(limit);

    try {
      const res = await queryDatabase<{
        id: string;
        conversation_id: string;
        incident_id: string | null;
        investigation_id: string | null;
        metadata: Record<string, unknown>;
        content: string;
        created_at: Date;
      }>(
        `
          SELECT m.id, m.conversation_id, m.incident_id, m.investigation_id, m.metadata, m.content, m.created_at
          FROM conversation_messages m
          WHERE ${conditions.join(' AND ')}
          ORDER BY m.created_at DESC
          LIMIT $${params.length}
        `,
        params,
      );

      return res.rows.map((r) => ({
        id: r.id,
        conversationId: r.conversation_id,
        incidentId: r.incident_id,
        investigationId: r.investigation_id,
        requestId: null,
        degradedSources: Array.isArray(r.metadata?.degradedSources)
          ? (r.metadata.degradedSources as string[])
          : [],
        summary: redactSensitiveText(r.content).sanitized.slice(0, 220),
        createdAt: r.created_at.toISOString(),
      }));
    } catch {
      return [];
    }
  }
}

export const diagnosticsTracker = new DiagnosticsTracker();
