import { z } from 'zod';
import {
  ChatbotToolName,
  EngineeringFeedback,
  Incident,
  IncidentSeverity,
  IncidentStatus,
  Investigation,
  ToolEvidenceCategory,
  ToolExecutionRecord,
} from '@opsmemory/shared';
import { incidentRepository } from '../../db/repositories/incident.repository';
import {
  InvestigationStore,
  investigationRepository,
} from '../../db/repositories/investigation.repository';
import { GroqToolDefinition } from '../../integrations/groq/groq.client';
import { LokiClient, lokiClient } from '../../integrations/monitoring/loki.client';
import {
  PrometheusClient,
  prometheusClient,
} from '../../integrations/monitoring/prometheus.client';
import { logger } from '../../utils/logger';
import { withTimeout } from '../../utils/resilience';
import { OpsMemoryEngine, memoryService } from '../memory/memory.service';
import { redactSensitiveText } from '../memory/memory-sanitizer';
import {
  InfrastructureProbeService,
  infrastructureProbeService,
} from './infrastructure-probe.service';

const TOOL_TIMEOUT_MS = 8000;

const SAFE_SERVICE_NAME = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9._-]+$/, 'Service name may only contain letters, numbers, dots, underscores, and hyphens');

const SAFE_SEARCH_TEXT = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(
    /^[a-zA-Z0-9 _.:/-]+$/,
    'Filter text contains disallowed characters; arbitrary queries or shell characters are blocked',
  );

const GetActiveIncidentsArgsSchema = z
  .object({
    severity: z.nativeEnum(IncidentSeverity).optional(),
    serviceName: SAFE_SERVICE_NAME.optional(),
    limit: z.coerce.number().int().min(1).max(50).default(15),
    tenantId: z.string().trim().min(1).optional(),
  })
  .strict();

const GetIncidentDetailsArgsSchema = z
  .object({
    incidentId: z.string().uuid('incidentId must be a valid UUID'),
    tenantId: z.string().trim().min(1).optional(),
  })
  .strict();

const QueryPrometheusArgsSchema = z
  .object({
    service: SAFE_SERVICE_NAME,
    metric: z
      .enum([
        'request_rate',
        'error_rate',
        'latency_p95',
        'cpu',
        'memory',
        'db_pool',
        'availability',
        'all',
      ])
      .default('all'),
    lookbackMinutes: z.coerce.number().int().min(1).max(180).default(15),
    tenantId: z.string().trim().min(1).optional(),
  })
  .strict();

const QueryLokiLogsArgsSchema = z
  .object({
    service: SAFE_SERVICE_NAME,
    level: z.enum(['error', 'warn', 'info', 'all']).default('error'),
    contains: SAFE_SEARCH_TEXT.optional(),
    lookbackMinutes: z.coerce.number().int().min(1).max(180).default(15),
    limit: z.coerce.number().int().min(1).max(50).default(25),
    tenantId: z.string().trim().min(1).optional(),
  })
  .strict();

const RecallHistoricalIncidentsArgsSchema = z
  .object({
    query: z.string().trim().min(2).max(500),
    affectedService: SAFE_SERVICE_NAME.optional(),
    onlyVerifiedSuccesses: z.boolean().default(false),
    limit: z.coerce.number().int().min(1).max(15).default(6),
    tenantId: z.string().trim().min(1).optional(),
  })
  .strict();

const GetInvestigationStatusArgsSchema = z
  .object({
    investigationId: z.string().uuid().optional(),
    incidentId: z.string().uuid().optional(),
    tenantId: z.string().trim().min(1).optional(),
  })
  .strict()
  .refine((data) => Boolean(data.investigationId || data.incidentId), {
    message: 'Either investigationId or incidentId is required',
  });

const GetServiceHealthArgsSchema = z
  .object({
    service: SAFE_SERVICE_NAME.optional(),
    tenantId: z.string().trim().min(1).optional(),
  })
  .strict();

const GetVerifiedResolutionHistoryArgsSchema = z
  .object({
    serviceName: SAFE_SERVICE_NAME.optional(),
    incidentId: z.string().uuid().optional(),
    query: z.string().trim().min(2).max(300).optional(),
    limit: z.coerce.number().int().min(1).max(20).default(8),
    tenantId: z.string().trim().min(1).optional(),
  })
  .strict();

export interface ToolIncidentPort {
  findById(id: string): Promise<Incident | null>;
  list(filter?: {
    status?: IncidentStatus;
    severity?: IncidentSeverity;
    serviceName?: string;
    limit?: number;
  }): Promise<{ incidents: Incident[]; total: number }>;
}

export interface ChatbotToolDeps {
  incidents?: ToolIncidentPort;
  investigations?: Pick<
    InvestigationStore,
    'findById' | 'listByIncidentId' | 'getTimeline' | 'listVerifiedFeedback'
  >;
  prometheus?: PrometheusClient;
  loki?: LokiClient;
  memory?: OpsMemoryEngine;
  probe?: InfrastructureProbeService;
}

export interface ToolExecutionContext {
  tenantId: string;
  userId: string;
  authorized: boolean;
  activeIncidentId?: string | null;
  activeInvestigationId?: string | null;
  activeService?: string | null;
}

function redactSecretsDeep(value: unknown): unknown {
  if (typeof value === 'string') {
    return redactSensitiveText(value).sanitized;
  }
  if (Array.isArray(value)) {
    return value.map(redactSecretsDeep);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (/(password|secret|api_?key|token|credential)/i.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSecretsDeep(v);
      }
    }
    return out;
  }
  return value;
}

const PROMQL_ALLOWLIST: Record<
  Exclude<z.infer<typeof QueryPrometheusArgsSchema>['metric'], 'all'>,
  { unit: string; build: (svc: string) => string }
> = {
  request_rate: {
    unit: 'req/s',
    build: (svc) => `sum(rate(http_requests_total{service="${svc}",route!="/metrics"}[1m]))`,
  },
  error_rate: {
    unit: '%',
    build: (svc) =>
      `100 * (sum(rate(http_errors_total{service="${svc}"}[1m])) / clamp_min(sum(rate(http_requests_total{service="${svc}",route!="/metrics"}[1m])), 0.001))`,
  },
  latency_p95: {
    unit: 's',
    build: (svc) =>
      `histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket{service="${svc}",route!="/metrics"}[1m])))`,
  },
  cpu: {
    unit: '%',
    build: (svc) => `max(process_cpu_utilization_percent{service="${svc}"})`,
  },
  memory: {
    unit: '%',
    build: (svc) => `max(process_memory_utilization_percent{service="${svc}"})`,
  },
  db_pool: {
    unit: '%',
    build: (svc) => `100 * max(db_connection_utilization_ratio{service="${svc}"})`,
  },
  availability: {
    unit: 'ratio',
    build: (svc) => `min(service_availability{service="${svc}"})`,
  },
};

export const CHATBOT_GROQ_TOOLS: GroqToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'get_active_incidents',
      description: 'List currently active (unresolved) incidents from PostgreSQL.',
      parameters: {
        type: 'object',
        properties: {
          severity: { type: 'string', enum: ['SEV1', 'SEV2', 'SEV3', 'SEV4'] },
          serviceName: { type: 'string', description: 'Registered or monitored service slug, e.g. payment-service' },
          limit: { type: 'number' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_incident_details',
      description: 'Fetch full metadata and lifecycle status for a specific incident UUID.',
      parameters: {
        type: 'object',
        properties: {
          incidentId: { type: 'string', description: 'UUID of the incident' },
        },
        required: ['incidentId'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'query_prometheus_metrics',
      description: 'Query live Prometheus metrics for a microservice using safe allow-listed metrics.',
      parameters: {
        type: 'object',
        properties: {
          service: { type: 'string', description: 'Registered or monitored service name, e.g. payment-service' },
          metric: {
            type: 'string',
            enum: ['request_rate', 'error_rate', 'latency_p95', 'cpu', 'memory', 'db_pool', 'availability', 'all'],
          },
          lookbackMinutes: { type: 'number' },
        },
        required: ['service'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'query_loki_logs',
      description: 'Query recent application logs from Loki for a microservice.',
      parameters: {
        type: 'object',
        properties: {
          service: { type: 'string' },
          level: { type: 'string', enum: ['error', 'warn', 'info', 'all'] },
          contains: { type: 'string', description: 'Optional plain substring filter' },
          lookbackMinutes: { type: 'number' },
          limit: { type: 'number' },
        },
        required: ['service'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'recall_historical_incidents',
      description: 'Search Hindsight long-term memory for similar historical incidents and outcomes.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Symptoms, error description, or SRE question' },
          affectedService: { type: 'string' },
          onlyVerifiedSuccesses: { type: 'boolean' },
          limit: { type: 'number' },
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_investigation_status',
      description: 'Retrieve investigation status, diagnostic summary, RCA hypotheses, resolution plan, and timeline.',
      parameters: {
        type: 'object',
        properties: {
          investigationId: { type: 'string' },
          incidentId: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_service_health',
      description: 'Check live service health, error rates, latency, and DB pool utilization across microservices.',
      parameters: {
        type: 'object',
        properties: {
          service: { type: 'string', description: 'Optional single microservice name' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_verified_resolution_history',
      description: 'Retrieve engineer-confirmed resolutions and feedback history from PostgreSQL and Hindsight.',
      parameters: {
        type: 'object',
        properties: {
          serviceName: { type: 'string' },
          incidentId: { type: 'string' },
          query: { type: 'string' },
          limit: { type: 'number' },
        },
        additionalProperties: false,
      },
    },
  },
];

export class ChatbotToolExecutor {
  private readonly incidents: ToolIncidentPort;
  private readonly investigations: Pick<
    InvestigationStore,
    'findById' | 'listByIncidentId' | 'getTimeline' | 'listVerifiedFeedback'
  >;
  private readonly prometheus: PrometheusClient;
  private readonly loki: LokiClient;
  private readonly memory: OpsMemoryEngine;
  private readonly probe: InfrastructureProbeService;

  constructor(deps: ChatbotToolDeps = {}) {
    this.incidents = deps.incidents ?? incidentRepository;
    this.investigations = deps.investigations ?? investigationRepository;
    this.prometheus = deps.prometheus ?? prometheusClient;
    this.loki = deps.loki ?? lokiClient;
    this.memory = deps.memory ?? memoryService;
    this.probe = deps.probe ?? infrastructureProbeService;
  }

  async executeTool(
    toolName: ChatbotToolName,
    rawArgs: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ): Promise<ToolExecutionRecord> {
    const startedAt = Date.now();
    const evidenceCategory = this.getEvidenceCategory(toolName);

    // 1. Authorization gate before accessing incidents, investigations, or memories
    if (!ctx.authorized || !ctx.tenantId.trim() || !ctx.userId.trim()) {
      logger.warn('Unauthorized chatbot tool access blocked', { toolName, tenantId: ctx.tenantId });
      return {
        toolName,
        arguments: rawArgs,
        status: 'unauthorized',
        durationMs: Date.now() - startedAt,
        evidenceCategory,
        summary: `Unauthorized access to tool "${toolName}"`,
        error: 'Caller is not authorized to access incident or memory resources',
      };
    }

    const requestedTenant =
      typeof rawArgs.tenantId === 'string' ? rawArgs.tenantId.trim() : undefined;
    if (requestedTenant && requestedTenant !== ctx.tenantId) {
      logger.warn('Cross-tenant tool invocation denied', {
        toolName,
        callerTenant: ctx.tenantId,
        requestedTenant,
      });
      return {
        toolName,
        arguments: rawArgs,
        status: 'unauthorized',
        durationMs: Date.now() - startedAt,
        evidenceCategory,
        summary: `Cross-tenant access denied for "${toolName}"`,
        error: `Tenant mismatch: unauthorized access to tenant "${requestedTenant}"`,
      };
    }

    // 2. Validate tool arguments strictly with Zod (blocks arbitrary SQL/shell/PromQL injection)
    const validated = this.validateArgs(toolName, rawArgs);
    if (!validated.success) {
      return {
        toolName,
        arguments: rawArgs,
        status: 'validation_error',
        durationMs: Date.now() - startedAt,
        evidenceCategory,
        summary: `Invalid arguments for "${toolName}"`,
        error: validated.error,
      };
    }

    // 3. Execute tool with timeout and independent error isolation
    try {
      const result = await withTimeout(
        () => this.dispatchTool(toolName, validated.data, ctx),
        TOOL_TIMEOUT_MS,
        `chatbot.tool.${toolName}`,
      );

      if (result.unauthorized) {
        return {
          toolName,
          arguments: validated.data,
          status: 'unauthorized',
          durationMs: Date.now() - startedAt,
          evidenceCategory,
          summary: result.summary,
          error: result.unauthorized,
        };
      }

      const sanitizedData = redactSecretsDeep(result.data);
      const durationMs = Date.now() - startedAt;

      logger.info('Chatbot tool executed', {
        toolName,
        durationMs,
        status: 'succeeded',
        tenantId: ctx.tenantId,
      });

      return {
        toolName,
        arguments: validated.data,
        status: 'succeeded',
        durationMs,
        evidenceCategory,
        summary: result.summary,
        data: sanitizedData,
      };
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      const errorMessage = err instanceof Error ? err.message : String(err);

      logger.warn('Chatbot tool execution failed independently', {
        toolName,
        durationMs,
        error: err,
      });

      return {
        toolName,
        arguments: validated.data,
        status: 'failed',
        durationMs,
        evidenceCategory,
        summary: `Tool "${toolName}" failed: ${errorMessage}`,
        error: errorMessage,
      };
    }
  }

  private getEvidenceCategory(toolName: ChatbotToolName): ToolEvidenceCategory {
    if (toolName === 'recall_historical_incidents') {
      return 'HISTORICAL_MEMORY';
    }
    if (toolName === 'get_verified_resolution_history') {
      return 'CONFIRMED_FEEDBACK';
    }
    return 'LIVE_INFRASTRUCTURE';
  }

  private validateArgs(
    toolName: ChatbotToolName,
    rawArgs: Record<string, unknown>,
  ): { success: true; data: Record<string, unknown> } | { success: false; error: string } {
    const schemaMap: Record<ChatbotToolName, z.ZodTypeAny> = {
      get_active_incidents: GetActiveIncidentsArgsSchema,
      get_incident_details: GetIncidentDetailsArgsSchema,
      query_prometheus_metrics: QueryPrometheusArgsSchema,
      query_loki_logs: QueryLokiLogsArgsSchema,
      recall_historical_incidents: RecallHistoricalIncidentsArgsSchema,
      get_investigation_status: GetInvestigationStatusArgsSchema,
      get_service_health: GetServiceHealthArgsSchema,
      get_verified_resolution_history: GetVerifiedResolutionHistoryArgsSchema,
    };

    const parsed = schemaMap[toolName].safeParse(rawArgs);
    if (!parsed.success) {
      return {
        success: false,
        error: parsed.error.issues
          .map((i) => `${i.path.join('.') || 'args'}: ${i.message}`)
          .join('; '),
      };
    }
    return { success: true, data: parsed.data as Record<string, unknown> };
  }

  private async dispatchTool(
    toolName: ChatbotToolName,
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ): Promise<{ summary: string; data: unknown; unauthorized?: string }> {
    switch (toolName) {
      case 'get_active_incidents': {
        const typed = args as z.infer<typeof GetActiveIncidentsArgsSchema>;
        const { incidents } = await this.incidents.list({
          severity: typed.severity,
          serviceName: typed.serviceName,
          limit: typed.limit,
        });
        const active = incidents.filter((i) => i.status !== IncidentStatus.RESOLVED);
        return {
          summary: `Found ${active.length} active incident(s).`,
          data: { activeIncidents: active, totalActive: active.length },
        };
      }

      case 'get_incident_details': {
        const typed = args as z.infer<typeof GetIncidentDetailsArgsSchema>;
        const incident = await this.incidents.findById(typed.incidentId);
        if (!incident) {
          return {
            summary: `Incident ${typed.incidentId} was not found.`,
            data: { incident: null },
          };
        }
        return {
          summary: `Retrieved incident ${incident.incidentCode} (${incident.serviceName}, ${incident.status}).`,
          data: { incident },
        };
      }

      case 'query_prometheus_metrics': {
        const typed = args as z.infer<typeof QueryPrometheusArgsSchema>;
        const end = new Date();
        const start = new Date(end.getTime() - typed.lookbackMinutes * 60_000);
        const metricKeys =
          typed.metric === 'all'
            ? (Object.keys(PROMQL_ALLOWLIST) as Array<keyof typeof PROMQL_ALLOWLIST>)
            : [typed.metric];

        const results = await Promise.all(
          metricKeys.map(async (key) => {
            const spec = PROMQL_ALLOWLIST[key];
            const res = await this.prometheus.queryRange({
              query: spec.build(typed.service),
              startIso: start.toISOString(),
              endIso: end.toISOString(),
              stepSeconds: 15,
            });
            const latest = res.samples[res.samples.length - 1];
            return {
              metric: key,
              unit: spec.unit,
              latestValue: latest ? Math.round(latest.value * 100) / 100 : null,
              latestTimestamp: latest?.timestampIso ?? null,
              sampleCount: res.samples.length,
            };
          }),
        );

        return {
          summary: `Queried ${results.length} Prometheus metric(s) for ${typed.service}.`,
          data: { service: typed.service, windowEnd: end.toISOString(), metrics: results },
        };
      }

      case 'query_loki_logs': {
        const typed = args as z.infer<typeof QueryLokiLogsArgsSchema>;
        const end = new Date();
        const start = new Date(end.getTime() - typed.lookbackMinutes * 60_000);
        const levelSelector =
          typed.level === 'all' ? '' : `, level="${typed.level}"`;
        const containsClause = typed.contains
          ? ` |= "${typed.contains.replace(/"/g, '')}"`
          : '';
        const query = `{service="${typed.service}"${levelSelector}}${containsClause}`;

        const entries = await this.loki.queryRange({
          query,
          startIso: start.toISOString(),
          endIso: end.toISOString(),
          limit: typed.limit,
          serviceFallback: typed.service,
        });

        return {
          summary: `Retrieved ${entries.length} Loki log entry(ies) for ${typed.service}.`,
          data: { service: typed.service, logCount: entries.length, entries },
        };
      }

      case 'recall_historical_incidents': {
        const typed = args as z.infer<typeof RecallHistoricalIncidentsArgsSchema>;
        const recall = await this.memory.recallRelevantMemories({
          tenantId: ctx.tenantId,
          affectedService: typed.affectedService,
          userQuestion: typed.query,
          onlyVerifiedSuccesses: typed.onlyVerifiedSuccesses,
          limit: typed.limit,
          includeUnsuccessful: true,
        });

        if (recall.degraded) {
          throw new Error(recall.degradedReason ?? 'Hindsight recall degraded');
        }

        return {
          summary: `Recalled ${recall.memories.length} historical memory(ies) (${recall.verifiedSuccesses.length} verified, ${recall.unsuccessfulAttempts.length} unsuccessful).`,
          data: recall,
        };
      }

      case 'get_investigation_status': {
        const typed = args as z.infer<typeof GetInvestigationStatusArgsSchema>;
        let investigation: Investigation | null = null;
        if (typed.investigationId) {
          investigation = await this.investigations.findById(typed.investigationId);
        } else if (typed.incidentId) {
          const list = await this.investigations.listByIncidentId(typed.incidentId);
          investigation = list[0] ?? null;
        }

        if (!investigation) {
          return {
            summary: 'No investigation record found.',
            data: { investigation: null, timeline: [] },
          };
        }

        if (investigation.tenantId && investigation.tenantId !== ctx.tenantId) {
          return {
            summary: 'Unauthorized access to investigation',
            data: null,
            unauthorized: `Investigation ${investigation.id} belongs to another tenant`,
          };
        }

        const timeline = await this.investigations.getTimeline(investigation.id);
        const causeNote = investigation.rootCauseSummary || investigation.hypothesis;
        return {
          summary: causeNote
            ? `Investigation ${investigation.id} is ${investigation.status}. Suspected cause: ${causeNote}`
            : `Investigation ${investigation.id} is ${investigation.status}.`,
          data: { investigation, timeline },
        };
      }

      case 'get_service_health': {
        const typed = args as z.infer<typeof GetServiceHealthArgsSchema>;
        const snapshot = await this.probe.getLiveInfrastructureState(typed.service);
        return {
          summary: `Checked live health for ${snapshot.services.length} service(s); ${snapshot.activeCriticalIncidents.length} active critical incident(s).`,
          data: snapshot,
        };
      }

      case 'get_verified_resolution_history': {
        const typed = args as z.infer<typeof GetVerifiedResolutionHistoryArgsSchema>;

        const [feedbackList, memoryRecall] = await Promise.all([
          this.investigations.listVerifiedFeedback
            ? this.investigations.listVerifiedFeedback({
                incidentId: typed.incidentId,
                serviceName: typed.serviceName,
                limit: typed.limit,
              })
            : Promise.resolve([] as EngineeringFeedback[]),
          this.memory.recallRelevantMemories({
            tenantId: ctx.tenantId,
            affectedService: typed.serviceName,
            userQuestion:
              typed.query ??
              `Verified resolutions and outcomes for ${typed.serviceName ?? 'services'}`,
            onlyVerifiedSuccesses: false,
            includeUnsuccessful: true,
            limit: typed.limit,
          }),
        ]);

        return {
          summary: `Retrieved ${feedbackList.length} confirmed feedback record(s) and ${memoryRecall.verifiedSuccesses.length} verified Hindsight resolution(s).`,
          data: {
            confirmedEngineerFeedback: feedbackList,
            verifiedMemoryResolutions: memoryRecall.verifiedSuccesses,
            unsuccessfulMemoryAttempts: memoryRecall.unsuccessfulAttempts,
            memoryDegraded: memoryRecall.degraded,
          },
        };
      }
    }
  }
}

export const chatbotToolExecutor = new ChatbotToolExecutor();
