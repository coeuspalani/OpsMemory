'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import {
  Bot,
  Database,
  Loader2,
  MessageSquarePlus,
  Send,
  User,
  Wrench,
} from 'lucide-react';
import {
  Conversation,
  ConversationMessage,
  ConversationMessageRole,
  ConversationSourceCitation,
  EpistemicResponseBreakdown,
  Incident,
  ToolExecutionRecord,
} from '@opsmemory/shared';
import { AppShell } from '@/components/AppShell';
import { EmptyState, ErrorBanner, LoadingState } from '@/components/ui/States';
import { useIdentity } from '@/context/IdentityContext';
import {
  createConversation,
  fetchConversations,
  restoreConversation,
  streamChatMessage,
} from '@/lib/api-client';

const SUGGESTED_PROMPTS = [
  'Why did the Payment Service fail?',
  'Did we experience this before?',
  'Was the previous resolution successful?',
  'Is the Order Service healthy? Are there any active critical incidents?',
];

function ChatWorkspace() {
  const searchParams = useSearchParams();
  const requestedIncidentId = searchParams.get('incidentId') ?? undefined;
  const { identity } = useIdentity();

  const [sessions, setSessions] = useState<Conversation[]>([]);
  const [activeConversation, setActiveConversation] = useState<Conversation | null>(null);
  const [activeIncident, setActiveIncident] = useState<Incident | null>(null);
  const [messages, setMessages] = useState<ConversationMessage[]>([]);
  const [inputText, setInputText] = useState('');
  const [loadingSessions, setLoadingSessions] = useState(true);
  const [sending, setSending] = useState(false);
  const [streamingText, setStreamingText] = useState('');
  const [liveTools, setLiveTools] = useState<ToolExecutionRecord[]>([]);
  const [streamStage, setStreamStage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  const selectSession = useCallback(
    async (convId: string) => {
      setError(null);
      try {
        const restored = await restoreConversation(convId, {
          tenantId: identity.tenantId,
          userId: identity.userId,
        });
        setActiveConversation(restored.conversation);
        setMessages(restored.messages);
        setActiveIncident(restored.activeIncident);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to restore conversation');
      }
    },
    [identity.tenantId, identity.userId],
  );

  const loadSessions = useCallback(async () => {
    setLoadingSessions(true);
    setError(null);
    try {
      const list = await fetchConversations({
        tenantId: identity.tenantId,
        userId: identity.userId,
      });
      setSessions(list);

      if (requestedIncidentId) {
        const existingForIncident = list.find(
          (c) => c.incidentId === requestedIncidentId,
        );
        if (existingForIncident) {
          await selectSession(existingForIncident.id);
        } else {
          const created = await createConversation(
            { incidentId: requestedIncidentId },
            { tenantId: identity.tenantId, userId: identity.userId },
          );
          setSessions((prev) => [created, ...prev]);
          await selectSession(created.id);
        }
      } else if (list[0]) {
        await selectSession(list[0].id);
      } else {
        setActiveConversation(null);
        setMessages([]);
        setActiveIncident(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load conversations');
    } finally {
      setLoadingSessions(false);
    }
  }, [identity.tenantId, identity.userId, requestedIncidentId, selectSession]);

  useEffect(() => {
    void loadSessions();
  }, [loadSessions]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, streamingText]);

  const handleNewSession = async () => {
    setError(null);
    try {
      const created = await createConversation(
        requestedIncidentId ? { incidentId: requestedIncidentId } : {},
        { tenantId: identity.tenantId, userId: identity.userId },
      );
      setSessions((prev) => [created, ...prev]);
      await selectSession(created.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to create conversation');
    }
  };

  const handleSend = async (promptOverride?: string) => {
    const text = (promptOverride ?? inputText).trim();
    if (!text || sending) return;

    setSending(true);
    setError(null);
    setStreamingText('');
    setLiveTools([]);
    setStreamStage('initializing');

    try {
      let targetConv = activeConversation;
      if (!targetConv) {
        targetConv = await createConversation(
          requestedIncidentId ? { incidentId: requestedIncidentId } : {},
          { tenantId: identity.tenantId, userId: identity.userId },
        );
        setSessions((prev) => [targetConv!, ...prev]);
        setActiveConversation(targetConv);
      }

      if (!promptOverride) {
        setInputText('');
      }

      const turn = await streamChatMessage(
        targetConv.id,
        {
          message: text,
          incidentId: activeConversation?.incidentId ?? requestedIncidentId,
        },
        { tenantId: identity.tenantId, userId: identity.userId },
        {
          onStatus: (stage) => setStreamStage(stage),
          onTools: (tools) => setLiveTools(tools),
          onToken: (chunk) => setStreamingText((prev) => prev + chunk),
        },
      );

      setActiveConversation(turn.conversation);
      setMessages((prev) => [...prev, turn.userMessage, turn.assistantMessage]);
      setSessions((prev) =>
        prev.map((s) => (s.id === turn.conversation.id ? turn.conversation : s)),
      );
      setStreamingText('');
      setLiveTools([]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to send message');
    } finally {
      setSending(false);
      setStreamStage(null);
    }
  };

  return (
    <AppShell
      title="SRE AI Copilot"
      subtitle="Context-aware operational assistant with controlled tool calling and Hindsight memory"
      actions={
        <button
          type="button"
          onClick={() => void handleNewSession()}
          className="inline-flex items-center gap-1.5 rounded-md bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-700"
        >
          <MessageSquarePlus className="h-3.5 w-3.5" />
          New Session
        </button>
      }
    >
      <div className="grid gap-4 lg:grid-cols-[260px_minmax(0,1fr)]">
        {/* Session Sidebar */}
        <aside className="rounded-lg border border-slate-200 bg-white p-3 dark:border-slate-800 dark:bg-surface-900">
          <h2 className="px-2 text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            Persistent Sessions
          </h2>

          {loadingSessions ? (
            <div className="mt-3">
              <LoadingState label="Loading sessions..." />
            </div>
          ) : sessions.length === 0 ? (
            <p className="mt-3 px-2 text-xs text-slate-500">
              No saved sessions yet. Start a new conversation.
            </p>
          ) : (
            <div className="mt-2 space-y-1">
              {sessions.map((sess) => {
                const selected = activeConversation?.id === sess.id;
                return (
                  <button
                    key={sess.id}
                    type="button"
                    onClick={() => void selectSession(sess.id)}
                    className={`w-full rounded-md px-2.5 py-2 text-left text-xs transition ${
                      selected
                        ? 'bg-sky-50 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300'
                        : 'text-slate-700 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-surface-800'
                    }`}
                  >
                    <p className="truncate font-medium">{sess.title}</p>
                    <p className="mt-0.5 truncate font-mono text-[10px] text-slate-500 dark:text-slate-400">
                      {sess.activeService ?? 'general'} &middot;{' '}
                      {new Date(sess.updatedAt).toLocaleDateString()}
                    </p>
                  </button>
                );
              })}
            </div>
          )}
        </aside>

        {/* Chat Thread */}
        <section className="flex min-h-[640px] flex-col rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-surface-900">
          {/* Context Header */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-4 py-3 text-xs dark:border-slate-800">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold">
                {activeConversation?.title ?? 'New SRE Session'}
              </span>
              {activeIncident ? (
                <Link
                  href={`/incidents/${activeIncident.id}`}
                  className="rounded border border-sky-200 bg-sky-50 px-2 py-0.5 font-mono text-[11px] text-sky-700 hover:underline dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300"
                >
                  Incident: {activeIncident.incidentCode}
                </Link>
              ) : null}
              {activeConversation?.activeService ? (
                <span className="rounded bg-slate-100 px-2 py-0.5 font-mono text-[11px] dark:bg-surface-800">
                  Service: {activeConversation.activeService}
                </span>
              ) : null}
            </div>
            {activeConversation?.summary ? (
              <span className="text-[11px] text-slate-500 dark:text-slate-400">
                Session summarized ({activeConversation.summarizedMessageCount} msgs)
              </span>
            ) : null}
          </div>

          {error ? (
            <div className="p-4 pb-0">
              <ErrorBanner title="Chat request failed" message={error} />
            </div>
          ) : null}

          {/* Messages */}
          <div className="flex-1 space-y-4 overflow-y-auto p-4">
            {messages.length === 0 && !sending ? (
              <EmptyState
                title="Ask OpsMemory SRE Copilot"
                description="Ask about active incidents, live Prometheus/Loki telemetry, Hindsight historical resolutions, or teach OpsMemory verified operational fixes."
                action={
                  <div className="flex flex-wrap justify-center gap-2">
                    {SUGGESTED_PROMPTS.map((prompt) => (
                      <button
                        key={prompt}
                        type="button"
                        onClick={() => void handleSend(prompt)}
                        className="rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-surface-800 dark:text-slate-200 dark:hover:bg-slate-700"
                      >
                        {prompt}
                      </button>
                    ))}
                  </div>
                }
              />
            ) : null}

            {messages.map((msg) => {
              const isUser = msg.role === ConversationMessageRole.USER;
              const meta = msg.metadata as {
                sources?: ConversationSourceCitation[];
                toolExecutions?: ToolExecutionRecord[];
                epistemicBreakdown?: EpistemicResponseBreakdown;
                memoryRetained?: boolean;
              };

              return (
                <div
                  key={msg.id}
                  className={`flex gap-3 ${isUser ? 'justify-end' : 'justify-start'}`}
                >
                  {!isUser ? (
                    <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-slate-200 bg-slate-100 text-sky-600 dark:border-slate-700 dark:bg-surface-800 dark:text-sky-400">
                      <Bot className="h-4 w-4" />
                    </div>
                  ) : null}

                  <div
                    className={`max-w-3xl space-y-2 rounded-lg border px-4 py-3 text-xs ${
                      isUser
                        ? 'border-sky-600 bg-sky-600 text-white'
                        : 'border-slate-200 bg-slate-50 text-slate-800 dark:border-slate-800 dark:bg-surface-950 dark:text-slate-200'
                    }`}
                  >
                    <p className="whitespace-pre-line leading-relaxed">{msg.content}</p>

                    {!isUser && meta?.memoryRetained ? (
                      <div className="inline-flex items-center gap-1 rounded bg-emerald-100 px-2 py-0.5 text-[10px] font-medium text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300">
                        <Database className="h-3 w-3" />
                        Engineering knowledge retained in Hindsight
                      </div>
                    ) : null}

                    {/* Executed Tools */}
                    {!isUser && meta?.toolExecutions && meta.toolExecutions.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        {meta.toolExecutions.map((tool, i) => (
                          <span
                            key={`${tool.toolName}-${i}`}
                            className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 font-mono text-[10px] ${
                              tool.status === 'succeeded'
                                ? 'border-slate-200 bg-white text-slate-600 dark:border-slate-700 dark:bg-surface-900 dark:text-slate-300'
                                : 'border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300'
                            }`}
                          >
                            <Wrench className="h-2.5 w-2.5" />
                            {tool.toolName} ({tool.status}, {tool.durationMs}ms)
                          </span>
                        ))}
                      </div>
                    ) : null}

                    {/* Epistemic Distinction Breakdown */}
                    {!isUser && meta?.epistemicBreakdown ? (
                      <div className="grid gap-2 border-t border-slate-200 pt-2 text-[11px] dark:border-slate-800 sm:grid-cols-2">
                        {meta.epistemicBreakdown.liveInfrastructureEvidence.length > 0 ? (
                          <div>
                            <span className="font-semibold text-sky-700 dark:text-sky-300">
                              Live Evidence:
                            </span>
                            <ul className="mt-0.5 list-disc pl-4 text-slate-600 dark:text-slate-400">
                              {meta.epistemicBreakdown.liveInfrastructureEvidence.map((e, i) => (
                                <li key={i}>{e}</li>
                              ))}
                            </ul>
                          </div>
                        ) : null}
                        {meta.epistemicBreakdown.retrievedHistoricalMemory.length > 0 ? (
                          <div>
                            <span className="font-semibold text-indigo-700 dark:text-indigo-300">
                              Historical Memory:
                            </span>
                            <ul className="mt-0.5 list-disc pl-4 text-slate-600 dark:text-slate-400">
                              {meta.epistemicBreakdown.retrievedHistoricalMemory.map((e, i) => (
                                <li key={i}>{e}</li>
                              ))}
                            </ul>
                          </div>
                        ) : null}
                        {meta.epistemicBreakdown.confirmedEngineerFeedback.length > 0 ? (
                          <div>
                            <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                              Confirmed Feedback:
                            </span>
                            <ul className="mt-0.5 list-disc pl-4 text-slate-600 dark:text-slate-400">
                              {meta.epistemicBreakdown.confirmedEngineerFeedback.map((e, i) => (
                                <li key={i}>{e}</li>
                              ))}
                            </ul>
                          </div>
                        ) : null}
                      </div>
                    ) : null}

                    {/* Citations */}
                    {!isUser && meta?.sources && meta.sources.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5 border-t border-slate-200 pt-2 dark:border-slate-800">
                        {meta.sources.map((src, idx) =>
                          src.sourceType === 'INCIDENT_RECORD' ? (
                            <Link
                              key={`${src.referenceId}-${idx}`}
                              href={`/incidents/${src.referenceId}`}
                              className="rounded bg-sky-100 px-2 py-0.5 font-mono text-[10px] text-sky-800 hover:underline dark:bg-sky-500/15 dark:text-sky-300"
                            >
                              {src.label}
                            </Link>
                          ) : (
                            <span
                              key={`${src.referenceId}-${idx}`}
                              className="rounded bg-slate-200/70 px-2 py-0.5 font-mono text-[10px] text-slate-700 dark:bg-surface-800 dark:text-slate-300"
                            >
                              [{src.sourceType}] {src.label}
                            </span>
                          ),
                        )}
                      </div>
                    ) : null}
                  </div>

                  {isUser ? (
                    <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-slate-200 bg-slate-100 text-slate-600 dark:border-slate-700 dark:bg-surface-800 dark:text-slate-300">
                      <User className="h-4 w-4" />
                    </div>
                  ) : null}
                </div>
              );
            })}

            {sending ? (
              <div className="flex gap-3">
                <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-slate-200 bg-slate-100 text-sky-600 dark:border-slate-700 dark:bg-surface-800 dark:text-sky-400">
                  <Loader2 className="h-4 w-4 animate-spin" />
                </div>
                <div className="max-w-3xl space-y-2 rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-xs dark:border-slate-800 dark:bg-surface-950">
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    Stage: {streamStage ?? 'processing'}...
                  </p>
                  {liveTools.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5">
                      {liveTools.map((t, i) => (
                        <span
                          key={`${t.toolName}-${i}`}
                          className="rounded border border-slate-200 bg-white px-2 py-0.5 font-mono text-[10px] dark:border-slate-700 dark:bg-surface-900"
                        >
                          {t.toolName} ({t.status})
                        </span>
                      ))}
                    </div>
                  ) : null}
                  {streamingText ? (
                    <p className="whitespace-pre-line leading-relaxed">{streamingText}</p>
                  ) : null}
                </div>
              </div>
            ) : null}
            <div ref={bottomRef} />
          </div>

          {/* Input */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleSend();
            }}
            className="flex items-center gap-2 border-t border-slate-200 p-3 dark:border-slate-800"
          >
            <input
              type="text"
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              disabled={sending}
              placeholder="Ask about active incidents, live metrics/logs, historical fixes, or teach OpsMemory..."
              className="flex-1 rounded-md border border-slate-200 bg-white px-3 py-2 text-xs focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-surface-950"
            />
            <button
              type="submit"
              disabled={sending || !inputText.trim()}
              className="inline-flex items-center gap-1.5 rounded-md bg-sky-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-sky-700 disabled:opacity-50"
            >
              {sending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Send className="h-3.5 w-3.5" />
              )}
              Send
            </button>
          </form>
        </section>
      </div>
    </AppShell>
  );
}

export default function ChatPage() {
  return (
    <Suspense fallback={<LoadingState label="Initializing SRE Copilot..." />}>
      <ChatWorkspace />
    </Suspense>
  );
}
