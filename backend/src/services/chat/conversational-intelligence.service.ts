import { z } from 'zod';
import {
  ChatbotToolName,
  ChatTurnResult,
  Conversation,
  ConversationMessage,
  ConversationMessageRole,
  ConversationSourceCitation,
  EpistemicResponseBreakdown,
  Incident,
  Investigation,
  ToolExecutionRecord,
} from '@opsmemory/shared';
import { getEnvConfig } from '../../config/env';
import {
  ConversationStore,
  conversationRepository,
} from '../../db/repositories/conversation.repository';
import { incidentRepository } from '../../db/repositories/incident.repository';
import {
  InvestigationStore,
  investigationRepository,
} from '../../db/repositories/investigation.repository';
import { monitoredServiceRepository } from '../../db/repositories/monitored-service.repository';
import {
  GroqChatMessage,
  GroqLlmService,
  groqLlmService,
} from '../../integrations/groq/groq.client';
import { diagnosticsTracker } from '../../telemetry/diagnostics-tracker';
import { AppError } from '../../utils/app-error';
import { logger } from '../../utils/logger';
import {
  setConversationContext,
  setIncidentContext,
  setInvestigationContext,
} from '../../utils/request-context';
import { OpsMemoryEngine, memoryService } from '../memory/memory.service';
import {
  evaluateChatMemoryRetention,
  extractMentionedService,
} from './chat-memory-policy';
import {
  CHATBOT_GROQ_TOOLS,
  ChatbotToolExecutor,
  ToolExecutionContext,
} from './chatbot-tools';
import {
  InfrastructureProbeService,
  infrastructureProbeService,
} from './infrastructure-probe.service';

const RECENT_MESSAGES_WINDOW = 6;
const SUMMARIZE_THRESHOLD = 8;
const MAX_TOOL_ROUNDS = 3;
const MAX_TOOL_CALLS_PER_TURN = 6;

const ALLOWED_TOOL_NAMES = new Set<string>(
  CHATBOT_GROQ_TOOLS.map((t) => t.function.name),
);

const StringListSchema = z
  .array(z.string())
  .optional()
  .default([])
  .transform((items) => items.map((item) => item.trim()).filter(Boolean));

const ChatLlmStructuredAnswerSchema = z.object({
  answer: z.string().trim().min(1),
  liveInfrastructureEvidence: StringListSchema,
  retrievedHistoricalMemory: StringListSchema,
  llmInterpretation: z
    .string()
    .trim()
    .nullish()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
  confirmedEngineerFeedback: StringListSchema,
  referencedSourceIds: StringListSchema,
  uncertainties: StringListSchema,
});

export interface IncidentLookupPort {
  findById(id: string): Promise<Incident | null>;
  list(filter?: {
    serviceName?: string;
    limit?: number;
  }): Promise<{ incidents: Incident[]; total: number }>;
}

export interface ConversationalEngineDeps {
  conversations?: ConversationStore;
  incidents?: IncidentLookupPort;
  investigations?: Pick<
    InvestigationStore,
    'findById' | 'listByIncidentId' | 'getTimeline' | 'listVerifiedFeedback'
  >;
  memory?: OpsMemoryEngine;
  probe?: InfrastructureProbeService;
  llm?: GroqLlmService;
  toolExecutor?: ChatbotToolExecutor;
}

const CASUAL_NO_TOOL_PATTERN =
  /^(hi|hello|hey|thanks|thank you|thx|ok|okay|got it|cool|bye|goodbye)[!.\s]*$/i;

function isCasualNoToolMessage(message: string): boolean {
  return CASUAL_NO_TOOL_PATTERN.test(message.trim());
}

export class ConversationalIntelligenceService {
  private readonly conversations: ConversationStore;
  private readonly incidents: IncidentLookupPort;
  private readonly investigations: Pick<
    InvestigationStore,
    'findById' | 'listByIncidentId' | 'getTimeline' | 'listVerifiedFeedback'
  >;
  private readonly memory: OpsMemoryEngine;
  private readonly probe: InfrastructureProbeService;
  private readonly llm: GroqLlmService;
  private readonly toolExecutor: ChatbotToolExecutor;

  constructor(deps: ConversationalEngineDeps = {}) {
    this.conversations = deps.conversations ?? conversationRepository;
    this.incidents = deps.incidents ?? incidentRepository;
    this.investigations = deps.investigations ?? investigationRepository;
    this.memory = deps.memory ?? memoryService;
    this.probe = deps.probe ?? infrastructureProbeService;
    this.llm = deps.llm ?? groqLlmService;
    this.toolExecutor =
      deps.toolExecutor ??
      new ChatbotToolExecutor({
        incidents: this.incidents,
        investigations: this.investigations,
        memory: this.memory,
        probe: this.probe,
      });
  }

  async createSession(input: {
    tenantId?: string;
    userId: string;
    incidentId?: string;
    serviceName?: string;
    title?: string;
  }): Promise<Conversation> {
    const tenantId = input.tenantId?.trim() || getEnvConfig().DEFAULT_TENANT_ID;
    let incident: Incident | null = null;
    let activeInvestigationId: string | null = null;
    let activeService = input.serviceName?.trim() || null;

    if (input.incidentId) {
      incident = await this.incidents.findById(input.incidentId);
      if (!incident) {
        throw AppError.notFound(`Incident ${input.incidentId} not found`);
      }
      activeService = incident.serviceName;
      const invs = await this.investigations.listByIncidentId(incident.id);
      activeInvestigationId = invs[0]?.id ?? null;
    }

    const title =
      input.title?.trim() ||
      (incident
        ? `${incident.incidentCode}: ${incident.title}`
        : activeService
          ? `SRE Session (${activeService})`
          : 'OpsMemory SRE Assistant');

    const conversation = await this.conversations.createConversation({
      tenantId,
      userId: input.userId,
      incidentId: incident?.id ?? null,
      activeInvestigationId,
      activeService,
      title,
    });

    logger.info('Created SRE conversation session', {
      conversationId: conversation.id,
      tenantId,
      userId: input.userId,
      incidentId: conversation.incidentId,
      activeService: conversation.activeService,
    });

    return conversation;
  }

  async listSessions(scope: {
    tenantId?: string;
    userId: string;
    incidentId?: string;
  }): Promise<Conversation[]> {
    const tenantId = scope.tenantId?.trim() || getEnvConfig().DEFAULT_TENANT_ID;
    return this.conversations.listByScope({
      tenantId,
      userId: scope.userId,
      incidentId: scope.incidentId,
    });
  }

  async restoreSession(
    conversationId: string,
    scope: { tenantId?: string; userId: string },
  ): Promise<{
    conversation: Conversation;
    messages: ConversationMessage[];
    activeIncident: Incident | null;
    activeInvestigation: Investigation | null;
  }> {
    const tenantId = scope.tenantId?.trim() || getEnvConfig().DEFAULT_TENANT_ID;
    const conversation = await this.conversations.findById(conversationId, {
      tenantId,
      userId: scope.userId,
    });

    if (!conversation) {
      throw AppError.notFound(`Conversation ${conversationId} not found`);
    }

    const messages = await this.conversations.getMessages(conversation.id, 100);
    const activeIncident = conversation.incidentId
      ? await this.incidents.findById(conversation.incidentId)
      : null;
    const activeInvestigation = conversation.activeInvestigationId
      ? await this.investigations.findById(conversation.activeInvestigationId)
      : null;

    return {
      conversation,
      messages,
      activeIncident,
      activeInvestigation,
    };
  }

  async sendMessage(params: {
    conversationId: string;
    tenantId?: string;
    userId: string;
    message: string;
    incidentId?: string;
    serviceName?: string;
  }): Promise<ChatTurnResult> {
    setConversationContext(params.conversationId);
    if (params.incidentId) {
      setIncidentContext(params.incidentId);
    }

    return diagnosticsTracker.trackAgentExecution(
      {
        agentName: 'conversational_intelligence',
        operation: 'send_message',
        inputReference: `conversation:${params.conversationId}`,
        conversationId: params.conversationId,
        incidentId: params.incidentId ?? null,
        classifyResult: (result) =>
          result.degradedSources.length > 0
            ? {
                outputStatus: 'DEGRADED',
                errorCode: 'CHATBOT_SOURCE_DEGRADED',
                errorMessage: `Degraded sources: ${result.degradedSources.join(', ')}`,
              }
            : { outputStatus: 'SUCCEEDED' },
      },
      async () => {
        const tenantId = params.tenantId?.trim() || getEnvConfig().DEFAULT_TENANT_ID;
        const existingSession = await this.conversations.findById(params.conversationId, {
          tenantId,
          userId: params.userId,
        });

        if (!existingSession) {
          throw AppError.notFound(`Conversation ${params.conversationId} not found`);
        }

        // 1. Resolve active incident & service scope without confusing two incidents
        const resolvedContext = await this.resolveTurnContext(existingSession, params);
        let conversation = resolvedContext.conversation;
        const activeIncident = resolvedContext.incident;
        const activeInvestigation = resolvedContext.investigation;

        if (activeIncident) {
          setIncidentContext(activeIncident.id);
        }
        if (activeInvestigation) {
          setInvestigationContext(activeInvestigation.id);
        }

    const userMessage = await this.conversations.appendMessage({
      conversationId: conversation.id,
      incidentId: activeIncident?.id ?? null,
      investigationId: activeInvestigation?.id ?? null,
      role: ConversationMessageRole.USER,
      content: params.message,
      metadata: {
        userId: params.userId,
        activeService: conversation.activeService,
      },
    });

    const degradedSources: string[] = [];
    const sources: ConversationSourceCitation[] = [];

    // 2. Evaluate explicit memory retention policy (never retain casual chat!)
    const retentionDecision = evaluateChatMemoryRetention({
      message: params.message,
      tenantId,
      userId: params.userId,
      activeIncidentId: activeIncident?.id ?? null,
      activeService: conversation.activeService,
    });

    let memoryRetained = false;
    if (retentionDecision.shouldRetain && retentionDecision.experience) {
      const retainRes = await this.memory.retainExperience(retentionDecision.experience);
      memoryRetained = retainRes.retained;
      if (retainRes.degraded) {
        degradedSources.push('hindsight_retain');
      } else if (retainRes.retained) {
        sources.push({
          sourceType: 'ENGINEERING_KNOWLEDGE',
          referenceId: retentionDecision.experience.incidentId,
          label: `Retained engineering knowledge for ${retentionDecision.experience.affectedService}`,
          timestamp: retentionDecision.experience.timestamp,
          verificationStatus: retentionDecision.experience.verificationResult,
        });
      }
    }

    const allMessages = await this.conversations.getMessages(conversation.id, 100);
    const recentMessages = allMessages.slice(-RECENT_MESSAGES_WINDOW);

    // 3. Controlled tool calling (skip tools for casual chatter or pure knowledge storage)
    const toolExecutions: ToolExecutionRecord[] = [];
    const skipTools =
      isCasualNoToolMessage(params.message) ||
      (retentionDecision.shouldRetain && !params.message.includes('?'));

    if (!skipTools) {
      const toolContext: ToolExecutionContext = {
        tenantId,
        userId: params.userId,
        authorized: Boolean(tenantId && params.userId),
        activeIncidentId: activeIncident?.id ?? null,
        activeInvestigationId: activeInvestigation?.id ?? null,
        activeService: conversation.activeService,
      };

      const executed = await this.runControlledToolLoop({
        conversation,
        userMessage: params.message,
        recentMessages,
        activeIncident,
        activeInvestigation,
        toolContext,
      });
      toolExecutions.push(...executed.toolExecutions);
      if (executed.llmToolPlanningFailed) {
        degradedSources.push('groq_tool_planner');
      }
    }

    // Collect citations and degraded flags from executed tools + active scope
    if (activeIncident) {
      sources.push({
        sourceType: 'INCIDENT_RECORD',
        referenceId: activeIncident.id,
        label: `${activeIncident.incidentCode}: ${activeIncident.title} (${activeIncident.status})`,
        timestamp: activeIncident.startedAt,
      });
    }
    if (activeInvestigation) {
      sources.push({
        sourceType: 'CURRENT_INVESTIGATION',
        referenceId: activeInvestigation.id,
        label: `Investigation ${activeInvestigation.id} (${activeInvestigation.status})`,
        timestamp: activeInvestigation.startedAt,
      });
    }

    for (const exec of toolExecutions) {
      if (exec.status === 'failed' || exec.status === 'unauthorized' || exec.status === 'validation_error') {
        degradedSources.push(`tool:${exec.toolName}:${exec.status}`);
      } else {
        sources.push({
          sourceType:
            exec.evidenceCategory === 'HISTORICAL_MEMORY'
              ? 'HISTORICAL_MEMORY'
              : exec.evidenceCategory === 'CONFIRMED_FEEDBACK'
                ? 'CONFIRMED_FEEDBACK'
                : 'LIVE_TELEMETRY',
          referenceId: `${exec.toolName}`,
          label: exec.summary,
        });
      }
    }

    // 4. Synthesize grounded response preserving the 4 epistemic categories
    const { answerText, epistemicBreakdown, llmDegraded } =
      await this.synthesizeGroundedAnswer({
        conversation,
        userMessage: params.message,
        recentMessages,
        activeIncident,
        activeInvestigation,
        toolExecutions,
        memoryRetained,
        retentionReason: retentionDecision.reason,
        sources,
      });

    if (llmDegraded) {
      degradedSources.push('groq');
    }

    const assistantMessage = await this.conversations.appendMessage({
      conversationId: conversation.id,
      incidentId: activeIncident?.id ?? null,
      investigationId: activeInvestigation?.id ?? null,
      role: ConversationMessageRole.ASSISTANT,
      content: answerText,
      metadata: {
        sources,
        toolExecutions: toolExecutions.map((t) => ({
          toolName: t.toolName,
          arguments: t.arguments,
          status: t.status,
          durationMs: t.durationMs,
          evidenceCategory: t.evidenceCategory,
          summary: t.summary,
          error: t.error,
        })),
        epistemicBreakdown,
        degradedSources,
        memoryRetained,
        retentionReason: retentionDecision.reason,
      },
    });

    // 5. Rolling conversation summarization
    conversation = await this.maybeSummarizeConversation(
      conversation,
      [...allMessages, assistantMessage],
    );

    logger.info('Completed conversational turn', {
      conversationId: conversation.id,
      tenantId,
      userId: params.userId,
      incidentId: activeIncident?.id,
      investigationId: activeInvestigation?.id,
      toolCallCount: toolExecutions.length,
      memoryRetained,
      degradedSources,
    });

    return {
      conversation,
      userMessage,
      assistantMessage,
      sources,
      toolExecutions,
      epistemicBreakdown,
      memoryRetained,
      retentionReason: retentionDecision.reason,
      degradedSources,
    };
      },
    );
  }

  /**
   * Executes a bounded Groq tool-calling loop (max 3 rounds, max 6 calls, duplicate call guard).
   * Falls back to deterministic intent-based tool selection if Groq tool calling is unavailable.
   */
  private async runControlledToolLoop(params: {
    conversation: Conversation;
    userMessage: string;
    recentMessages: ConversationMessage[];
    activeIncident: Incident | null;
    activeInvestigation: Investigation | null;
    toolContext: ToolExecutionContext;
  }): Promise<{
    toolExecutions: ToolExecutionRecord[];
    llmToolPlanningFailed: boolean;
  }> {
    const executed: ToolExecutionRecord[] = [];
    const seenSignatures = new Set<string>();

    if (!this.llm.isConfigured()) {
      const deterministicPlan = this.selectDeterministicTools(
        params.userMessage,
        params.activeIncident,
        params.activeInvestigation,
        params.conversation.activeService,
      );
      for (const call of deterministicPlan.slice(0, MAX_TOOL_CALLS_PER_TURN)) {
        const record = await this.toolExecutor.executeTool(
          call.toolName,
          call.args,
          params.toolContext,
        );
        executed.push(record);
      }
      return { toolExecutions: executed, llmToolPlanningFailed: true };
    }

    const toolPlannerMessages: GroqChatMessage[] = [
      {
        role: 'system',
        content: [
          'You are the OpsMemory SRE Tool Orchestrator.',
          'Select ONLY the necessary approved tools to answer the engineer’s question accurately.',
          'Do NOT invoke unnecessary tools.',
          'Active Context:',
          `- activeIncidentId: ${params.activeIncident?.id ?? 'none'} (${params.activeIncident?.incidentCode ?? 'n/a'})`,
          `- activeInvestigationId: ${params.activeInvestigation?.id ?? 'none'}`,
          `- activeService: ${params.conversation.activeService ?? 'none'}`,
          `- summary: ${params.conversation.summary ?? 'none'}`,
        ].join('\n'),
      },
      ...params.recentMessages.slice(-4).map((m) => ({
        role: (m.role === ConversationMessageRole.USER ? 'user' : 'assistant') as
          | 'user'
          | 'assistant',
        content: m.content,
      })),
      {
        role: 'user',
        content: params.userMessage,
      },
    ];

    try {
      for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
        if (executed.length >= MAX_TOOL_CALLS_PER_TURN) {
          logger.warn('Reached maximum tool call cap per conversational turn', {
            conversationId: params.conversation.id,
            maxCalls: MAX_TOOL_CALLS_PER_TURN,
          });
          break;
        }

        const completion = await this.llm.createToolCompletion({
          operationName: 'chat.tool_selection',
          messages: toolPlannerMessages,
          tools: CHATBOT_GROQ_TOOLS,
          toolChoice: 'auto',
        });

        if (completion.toolCalls.length === 0) {
          break;
        }

        toolPlannerMessages.push({
          role: 'assistant',
          content: completion.content,
          tool_calls: completion.toolCalls,
        });

        for (const tc of completion.toolCalls) {
          if (executed.length >= MAX_TOOL_CALLS_PER_TURN) {
            break;
          }

          const toolName = tc.function.name;
          let parsedArgs: Record<string, unknown> = {};
          let parseError: string | null = null;

          try {
            const raw = JSON.parse(tc.function.arguments || '{}') as unknown;
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
              parseError = 'Tool arguments must be a JSON object';
            } else {
              parsedArgs = raw as Record<string, unknown>;
            }
          } catch {
            parseError = 'Malformed JSON in tool arguments';
          }

          let record: ToolExecutionRecord;
          if (!ALLOWED_TOOL_NAMES.has(toolName)) {
            record = {
              toolName: toolName as ChatbotToolName,
              arguments: parsedArgs,
              status: 'validation_error',
              durationMs: 0,
              evidenceCategory: 'LIVE_INFRASTRUCTURE',
              summary: `Rejected unknown tool "${toolName}"`,
              error: `Tool "${toolName}" is not in the approved allowlist`,
            };
          } else if (parseError) {
            record = {
              toolName: toolName as ChatbotToolName,
              arguments: {},
              status: 'validation_error',
              durationMs: 0,
              evidenceCategory: 'LIVE_INFRASTRUCTURE',
              summary: `Invalid JSON arguments for "${toolName}"`,
              error: parseError,
            };
          } else {
            const signature = `${toolName}:${JSON.stringify(parsedArgs)}`;
            if (seenSignatures.has(signature)) {
              // Prevent duplicate identical tool call loops within a single turn
              toolPlannerMessages.push({
                role: 'tool',
                tool_call_id: tc.id,
                name: toolName,
                content: JSON.stringify({
                  skipped: true,
                  reason: 'Identical tool call already executed in this turn',
                }),
              });
              continue;
            }
            seenSignatures.add(signature);

            record = await this.toolExecutor.executeTool(
              toolName as ChatbotToolName,
              parsedArgs,
              params.toolContext,
            );
          }

          executed.push(record);
          toolPlannerMessages.push({
            role: 'tool',
            tool_call_id: tc.id,
            name: toolName,
            content: JSON.stringify({
              status: record.status,
              evidenceCategory: record.evidenceCategory,
              summary: record.summary,
              data: record.data,
              error: record.error,
            }),
          });
        }
      }

      return { toolExecutions: executed, llmToolPlanningFailed: false };
    } catch (err) {
      logger.warn('Groq tool selection failed; falling back to deterministic tool plan', {
        conversationId: params.conversation.id,
        error: err,
      });

      const deterministicPlan = this.selectDeterministicTools(
        params.userMessage,
        params.activeIncident,
        params.activeInvestigation,
        params.conversation.activeService,
      );
      for (const call of deterministicPlan.slice(0, MAX_TOOL_CALLS_PER_TURN)) {
        const record = await this.toolExecutor.executeTool(
          call.toolName,
          call.args,
          params.toolContext,
        );
        executed.push(record);
      }

      return { toolExecutions: executed, llmToolPlanningFailed: true };
    }
  }

  private async getKnownServiceNames(): Promise<string[] | undefined> {
    if (process.env.NODE_ENV === 'test') {
      return undefined;
    }
    try {
      return await monitoredServiceRepository.listAllServiceNames();
    } catch {
      return undefined;
    }
  }

  private selectDeterministicTools(
    message: string,
    activeIncident: Incident | null,
    activeInvestigation: Investigation | null,
    activeService: string | null,
    knownServices?: string[],
  ): Array<{ toolName: ChatbotToolName; args: Record<string, unknown> }> {
    const lower = message.toLowerCase();
    const service = extractMentionedService(message, knownServices) ?? activeService ?? undefined;
    const plan: Array<{ toolName: ChatbotToolName; args: Record<string, unknown> }> = [];

    if (/\b(active|critical|open incidents|which incidents)\b/.test(lower)) {
      plan.push({
        toolName: 'get_active_incidents',
        args: service ? { serviceName: service } : {},
      });
    }

    if (/\b(healthy|health|up|down|elevated|status of)\b/.test(lower)) {
      plan.push({
        toolName: 'get_service_health',
        args: service ? { service } : {},
      });
    }

    if (/\b(metric|metrics|prometheus|cpu|memory|latency|error rate|db pool)\b/.test(lower) && service) {
      plan.push({
        toolName: 'query_prometheus_metrics',
        args: { service, metric: 'all', lookbackMinutes: 15 },
      });
    }

    if (/\b(log|logs|loki|errors|exception)\b/.test(lower) && service) {
      plan.push({
        toolName: 'query_loki_logs',
        args: { service, level: 'error', lookbackMinutes: 15, limit: 20 },
      });
    }

    if (activeIncident && /\b(why|fail|root cause|diagnosis|investigation)\b/.test(lower)) {
      plan.push({
        toolName: 'get_incident_details',
        args: { incidentId: activeIncident.id },
      });
      if (activeInvestigation) {
        plan.push({
          toolName: 'get_investigation_status',
          args: { investigationId: activeInvestigation.id },
        });
      }
    }

    if (/\b(before|previous|previously|last time|history|historical|fixed|resolved|remember)\b/.test(lower)) {
      plan.push({
        toolName: 'recall_historical_incidents',
        args: {
          query: message,
          ...(service ? { affectedService: service } : {}),
        },
      });
    }

    if (/\b(successful|verified|engineer feedback|confirmed)\b/.test(lower)) {
      plan.push({
        toolName: 'get_verified_resolution_history',
        args: {
          ...(service ? { serviceName: service } : {}),
          ...(activeIncident ? { incidentId: activeIncident.id } : {}),
          query: message,
        },
      });
    }

    return plan;
  }

  private async resolveTurnContext(
    session: Conversation,
    params: { incidentId?: string; serviceName?: string; message: string },
  ): Promise<{
    conversation: Conversation;
    incident: Incident | null;
    investigation: Investigation | null;
  }> {
    const knownServices = await this.getKnownServiceNames();
    let targetIncidentId = params.incidentId ?? session.incidentId;
    let targetService =
      params.serviceName?.trim() ||
      extractMentionedService(params.message, knownServices) ||
      session.activeService;

    if (
      !params.incidentId &&
      targetService &&
      session.activeService &&
      targetService.toLowerCase() !== session.activeService.toLowerCase()
    ) {
      const { incidents } = await this.incidents.list({
        serviceName: targetService,
        limit: 1,
      });
      targetIncidentId = incidents[0]?.id ?? null;
    } else if (!targetIncidentId && targetService) {
      const { incidents } = await this.incidents.list({
        serviceName: targetService,
        limit: 1,
      });
      targetIncidentId = incidents[0]?.id ?? null;
    }

    let incident: Incident | null = null;
    let investigation: Investigation | null = null;

    if (targetIncidentId) {
      incident = await this.incidents.findById(targetIncidentId);
      if (!incident && params.incidentId) {
        throw AppError.notFound(`Incident ${params.incidentId} not found`);
      }
      if (incident) {
        targetService = incident.serviceName;
        if (
          session.activeInvestigationId &&
          session.incidentId === incident.id
        ) {
          investigation = await this.investigations.findById(
            session.activeInvestigationId,
          );
        }
        if (!investigation) {
          const list = await this.investigations.listByIncidentId(incident.id);
          investigation = list[0] ?? null;
        }
      }
    }

    const contextChanged =
      (incident?.id ?? null) !== session.incidentId ||
      (investigation?.id ?? null) !== session.activeInvestigationId ||
      (targetService ?? null) !== session.activeService;

    const updatedConversation = contextChanged
      ? await this.conversations.updateContext(session.id, {
          incidentId: incident?.id ?? null,
          activeInvestigationId: investigation?.id ?? null,
          activeService: targetService ?? null,
        })
      : session;

    return {
      conversation: updatedConversation,
      incident,
      investigation,
    };
  }

  private async synthesizeGroundedAnswer(params: {
    conversation: Conversation;
    userMessage: string;
    recentMessages: ConversationMessage[];
    activeIncident: Incident | null;
    activeInvestigation: Investigation | null;
    toolExecutions: ToolExecutionRecord[];
    memoryRetained: boolean;
    retentionReason: string;
    sources: ConversationSourceCitation[];
  }): Promise<{
    answerText: string;
    epistemicBreakdown: EpistemicResponseBreakdown;
    llmDegraded: boolean;
  }> {
    const liveTools = params.toolExecutions.filter(
      (t) => t.status === 'succeeded' && t.evidenceCategory === 'LIVE_INFRASTRUCTURE',
    );
    const memoryTools = params.toolExecutions.filter(
      (t) => t.status === 'succeeded' && t.evidenceCategory === 'HISTORICAL_MEMORY',
    );
    const feedbackTools = params.toolExecutions.filter(
      (t) => t.status === 'succeeded' && t.evidenceCategory === 'CONFIRMED_FEEDBACK',
    );
    const failedTools = params.toolExecutions.filter((t) => t.status !== 'succeeded');

    if (isCasualNoToolMessage(params.userMessage) && !this.llm.isConfigured()) {
      const contextHint = params.activeIncident
        ? ` We are currently looking at incident ${params.activeIncident.incidentCode} (${params.activeIncident.serviceName}).`
        : '';
      return {
        answerText: `Hello! I'm OpsMemory SRE Copilot.${contextHint} Ask me why a service failed, check live Prometheus metrics or Loki logs, search past incidents, or record an operational fix.`,
        epistemicBreakdown: {
          liveInfrastructureEvidence: [],
          retrievedHistoricalMemory: [],
          llmInterpretation: 'Conversational greeting without telemetry lookup.',
          confirmedEngineerFeedback: [],
        },
        llmDegraded: true,
      };
    }

    if (!this.llm.isConfigured()) {
      return this.buildDeterministicBreakdownAnswer(
        params,
        liveTools,
        memoryTools,
        feedbackTools,
        failedTools,
        true,
      );
    }

    const systemPrompt = [
      'You are OpsMemory SRE Assistant, a clear and helpful Site Reliability Engineering copilot.',
      'Write "answer" in natural, concise engineering prose (avoid raw bracketed tool dumps).',
      'GROUNDING & EPISTEMIC RULES:',
      '1. NEVER invent tool results, metrics, log lines, timestamps, or historical memories.',
      '2. Preserve strict distinction across 4 arrays/fields in your JSON output:',
      '   - liveInfrastructureEvidence: concise facts ONLY from live telemetry, active incident records, or current investigation diagnostics.',
      '   - retrievedHistoricalMemory: concise facts ONLY from Hindsight recall tools (including verificationResult).',
      '   - confirmedEngineerFeedback: concise facts ONLY from verified engineer feedback / verified resolution history.',
      '   - llmInterpretation: your synthesis/reasoning clearly separated from raw observations.',
      '3. Always include relevant incident IDs/codes and timestamps when discussing an incident.',
      '4. If a tool failed or returned empty results, state it explicitly in uncertainties.',
      '5. Return valid JSON with keys: answer, liveInfrastructureEvidence, retrievedHistoricalMemory, llmInterpretation, confirmedEngineerFeedback, referencedSourceIds, uncertainties.',
    ].join('\n');

    const compactToolSummary = (t: ToolExecutionRecord) => ({
      toolName: t.toolName,
      status: t.status,
      summary: t.summary,
      error: t.error,
      data: this.extractCompactToolHighlights(t),
    });

    const payload = {
      conversationSummary: params.conversation.summary,
      recentTurns: params.recentMessages.map((m) => ({
        role: m.role,
        content: m.content.slice(0, 500),
        incidentId: m.incidentId,
        createdAt: m.createdAt,
      })),
      activeIncident: params.activeIncident
        ? {
            id: params.activeIncident.id,
            incidentCode: params.activeIncident.incidentCode,
            title: params.activeIncident.title,
            description: params.activeIncident.description,
            severity: params.activeIncident.severity,
            status: params.activeIncident.status,
            serviceName: params.activeIncident.serviceName,
            startedAt: params.activeIncident.startedAt,
          }
        : null,
      activeInvestigationSummary: params.activeInvestigation
        ? {
            id: params.activeInvestigation.id,
            status: params.activeInvestigation.status,
            hypothesis: params.activeInvestigation.hypothesis,
            rootCauseSummary: params.activeInvestigation.rootCauseSummary,
            confidenceScore: params.activeInvestigation.confidenceScore,
            diagnosticSummary:
              params.activeInvestigation.diagnosticResult?.diagnosticSummary ?? null,
            observedAnomalies:
              params.activeInvestigation.diagnosticResult?.observedAnomalies.slice(0, 5) ?? [],
            recommendedActions:
              params.activeInvestigation.recommendedActions.slice(0, 5),
            degradedStages: params.activeInvestigation.degradedStages,
          }
        : null,
      toolResultsByCategory: {
        liveInfrastructureEvidence: liveTools.map(compactToolSummary),
        retrievedHistoricalMemory: memoryTools.map(compactToolSummary),
        confirmedEngineerFeedback: feedbackTools.map(compactToolSummary),
        failedOrDeniedTools: failedTools.map(compactToolSummary),
      },
      memoryRetentionUpdate: {
        memoryRetained: params.memoryRetained,
        reason: params.retentionReason,
      },
      currentUserQuestion: params.userMessage,
    };

    try {
      const { data } = await this.llm.generateStructuredJson({
        operationName: 'chat.conversational_response',
        systemPrompt,
        userPrompt: JSON.stringify(payload, null, 2),
        schema: ChatLlmStructuredAnswerSchema,
        temperature: 0.15,
        maxTokens: 2000,
      });

      return {
        answerText: data.answer,
        epistemicBreakdown: {
          liveInfrastructureEvidence: data.liveInfrastructureEvidence,
          retrievedHistoricalMemory: data.retrievedHistoricalMemory,
          llmInterpretation: data.llmInterpretation ?? data.answer,
          confirmedEngineerFeedback: data.confirmedEngineerFeedback,
        },
        llmDegraded: false,
      };
    } catch (err) {
      logger.warn('Groq final synthesis failed; using deterministic source-backed fallback', {
        conversationId: params.conversation.id,
        error: err,
      });
      return this.buildDeterministicBreakdownAnswer(
        params,
        liveTools,
        memoryTools,
        feedbackTools,
        failedTools,
        true,
      );
    }
  }

  private extractCompactToolHighlights(tool: ToolExecutionRecord): unknown {
    if (!tool.data || typeof tool.data !== 'object') {
      return null;
    }
    const data = tool.data as Record<string, unknown>;
    if (tool.toolName === 'get_investigation_status' && data.investigation && typeof data.investigation === 'object') {
      const inv = data.investigation as Investigation;
      return {
        status: inv.status,
        hypothesis: inv.hypothesis,
        rootCauseSummary: inv.rootCauseSummary,
        confidenceScore: inv.confidenceScore,
        diagnosticSummary: inv.diagnosticResult?.diagnosticSummary ?? null,
        observedAnomalies: inv.diagnosticResult?.observedAnomalies.slice(0, 5) ?? [],
        recommendedActions: inv.recommendedActions.slice(0, 5),
        degradedStages: inv.degradedStages,
      };
    }
    if (tool.toolName === 'query_loki_logs' && Array.isArray(data.entries)) {
      return { logCount: data.logCount, sampleEntries: data.entries.slice(0, 6) };
    }
    if (tool.toolName === 'recall_historical_incidents') {
      return {
        memories: Array.isArray(data.memories) ? data.memories.slice(0, 5) : [],
        verifiedSuccesses: Array.isArray(data.verifiedSuccesses)
          ? data.verifiedSuccesses.slice(0, 5)
          : [],
        unsuccessfulAttempts: Array.isArray(data.unsuccessfulAttempts)
          ? data.unsuccessfulAttempts.slice(0, 3)
          : [],
        unconfirmedHypotheses: Array.isArray(data.unconfirmedHypotheses)
          ? data.unconfirmedHypotheses.slice(0, 3)
          : [],
      };
    }
    return data;
  }

  private buildDeterministicBreakdownAnswer(
    params: {
      userMessage?: string;
      activeIncident: Incident | null;
      activeInvestigation: Investigation | null;
      memoryRetained: boolean;
      retentionReason: string;
    },
    liveTools: ToolExecutionRecord[],
    memoryTools: ToolExecutionRecord[],
    feedbackTools: ToolExecutionRecord[],
    failedTools: ToolExecutionRecord[],
    llmDegraded: boolean,
  ): {
    answerText: string;
    epistemicBreakdown: EpistemicResponseBreakdown;
    llmDegraded: boolean;
  } {
    if (params.userMessage && isCasualNoToolMessage(params.userMessage)) {
      const contextHint = params.activeIncident
        ? ` We currently have ${params.activeIncident.incidentCode} (${params.activeIncident.serviceName}, ${params.activeIncident.status}) selected.`
        : '';
      return {
        answerText: `Hello! I'm OpsMemory SRE Copilot.${contextHint} Ask me about the root cause, Prometheus metrics, Loki error logs, or previous similar incidents.`,
        epistemicBreakdown: {
          liveInfrastructureEvidence: [],
          retrievedHistoricalMemory: [],
          llmInterpretation: 'Conversational greeting without telemetry lookup.',
          confirmedEngineerFeedback: [],
        },
        llmDegraded,
      };
    }

    const liveEvidence = liveTools.map((t) => `[${t.toolName}] ${t.summary}`);
    if (params.activeIncident) {
      liveEvidence.push(
        `Incident ${params.activeIncident.incidentCode} (${params.activeIncident.id}, ${params.activeIncident.serviceName}, ${params.activeIncident.status})`,
      );
    }

    const memoryEvidence = memoryTools.map((t) => `[${t.toolName}] ${t.summary}`);
    const feedbackEvidence = feedbackTools.map((t) => `[${t.toolName}] ${t.summary}`);
    if (params.memoryRetained) {
      feedbackEvidence.push(`Retained chat engineering knowledge (${params.retentionReason})`);
    }

    const proseLines: string[] = [];
    if (params.activeIncident) {
      proseLines.push(
        `Incident ${params.activeIncident.incidentCode} on ${params.activeIncident.serviceName} is currently ${params.activeIncident.status} (${params.activeIncident.severity}): ${params.activeIncident.title}.`,
      );
    }

    if (params.activeInvestigation) {
      const inv = params.activeInvestigation;
      const rootCause = inv.rootCauseSummary || inv.hypothesis;
      if (rootCause) {
        const confidencePct =
          inv.confidenceScore !== null ? ` (${Math.round(inv.confidenceScore * 100)}% confidence)` : '';
        proseLines.push(`Root Cause Analysis${confidencePct}: ${rootCause}`);
      } else {
        proseLines.push(`Investigation ${inv.id} is ${inv.status}.`);
      }

      if (inv.diagnosticResult?.diagnosticSummary) {
        proseLines.push(`Diagnostics: ${inv.diagnosticResult.diagnosticSummary}`);
      }
      if (inv.recommendedActions.length > 0) {
        proseLines.push(
          `Recommended next steps:\n- ${inv.recommendedActions.slice(0, 4).join('\n- ')}`,
        );
      }
    } else if (liveTools.length > 0) {
      proseLines.push(liveTools.map((t) => t.summary).join(' '));
    }

    if (memoryTools.length > 0) {
      proseLines.push(`Historical memory: ${memoryTools.map((t) => t.summary).join(' ')}`);
    }
    if (feedbackTools.length > 0) {
      proseLines.push(`Engineer feedback: ${feedbackTools.map((t) => t.summary).join(' ')}`);
    }
    if (failedTools.length > 0) {
      proseLines.push(
        `Some tools had errors: ${failedTools
          .map((t) => `${t.toolName} (${t.error ?? t.summary})`)
          .join('; ')}.`,
      );
    }
    if (proseLines.length === 0) {
      proseLines.push('No matching incident, live telemetry, or historical memory records were found for that question.');
    }
    if (llmDegraded) {
      proseLines.push(
        'Note: Groq LLM synthesis was unavailable for this turn, so this summary was generated directly from stored investigation and tool records (check Developer Diagnostics for Groq details).',
      );
    }

    const interpretation = llmDegraded
      ? 'Groq synthesis unavailable; presenting direct summary from verified investigation and tool records.'
      : proseLines.join('\n');

    return {
      answerText: proseLines.join('\n\n'),
      epistemicBreakdown: {
        liveInfrastructureEvidence: liveEvidence,
        retrievedHistoricalMemory: memoryEvidence,
        llmInterpretation: interpretation,
        confirmedEngineerFeedback: feedbackEvidence,
      },
      llmDegraded,
    };
  }

  private async maybeSummarizeConversation(
    conversation: Conversation,
    allMessages: ConversationMessage[],
  ): Promise<Conversation> {
    const unsummarizedCount = allMessages.length - conversation.summarizedMessageCount;
    if (unsummarizedCount < SUMMARIZE_THRESHOLD) {
      return conversation;
    }

    const cutoffIndex = Math.max(0, allMessages.length - RECENT_MESSAGES_WINDOW);
    const messagesToSummarize = allMessages.slice(0, cutoffIndex);
    if (messagesToSummarize.length === 0) {
      return conversation;
    }

    const transcript = messagesToSummarize
      .map(
        (m) =>
          `[${m.createdAt}] ${m.role}${m.incidentId ? ` (incident=${m.incidentId})` : ''}: ${m.content}`,
      )
      .join('\n');

    let summaryText: string;
    if (this.llm.isConfigured()) {
      try {
        const res = await this.llm.generateText({
          operationName: 'chat.summarize_session',
          messages: [
            {
              role: 'system',
              content:
                'Summarize this SRE conversation concisely while preserving incident IDs, affected services, timestamps, verified vs unverified findings, and unresolved questions.',
            },
            {
              role: 'user',
              content: `Previous summary:\n${conversation.summary ?? 'None'}\n\nTurns to fold in:\n${transcript}`,
            },
          ],
          temperature: 0.1,
          maxTokens: 500,
        });
        summaryText = res.text;
      } catch {
        summaryText = this.buildExtractiveSummary(conversation.summary, messagesToSummarize);
      }
    } else {
      summaryText = this.buildExtractiveSummary(conversation.summary, messagesToSummarize);
    }

    return this.conversations.updateContext(conversation.id, {
      summary: summaryText,
      summarizedMessageCount: cutoffIndex,
    });
  }

  private buildExtractiveSummary(
    previousSummary: string | null,
    messages: ConversationMessage[],
  ): string {
    const lines = messages.map(
      (m) => `${m.role}: ${m.content.replace(/\s+/g, ' ').slice(0, 140)}`,
    );
    return [previousSummary, ...lines].filter(Boolean).join(' | ').slice(0, 1500);
  }
}

export const conversationalIntelligenceService = new ConversationalIntelligenceService();
