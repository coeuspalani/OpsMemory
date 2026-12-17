'use client';

import Link from 'next/link';
import { FormEvent, useCallback, useEffect, useState } from 'react';
import { RefreshCw, Search, ShieldAlert, X } from 'lucide-react';
import {
  DeveloperDiagnosticsSearchFilter,
  DiagnosticsTimeWindow,
  ExternalApiCallRecord,
} from '@opsmemory/shared';
import { AppShell } from '@/components/AppShell';
import { InvestigationStatusBadge } from '@/components/ui/Badges';
import { EmptyState, ErrorBanner, LoadingState } from '@/components/ui/States';
import { useIdentity } from '@/context/IdentityContext';
import {
  DeveloperDiagnosticsResponse,
  SystemConnectivityCheck,
  fetchDeveloperDiagnostics,
} from '@/lib/api-client';

function ConnectivityCard({ item }: { item: SystemConnectivityCheck }) {
  const pillStyle =
    item.status === 'ok'
      ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300'
      : item.status === 'degraded'
        ? 'bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300'
        : item.status === 'unconfigured'
          ? 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-400'
          : 'bg-rose-100 text-rose-800 dark:bg-rose-500/15 dark:text-rose-300';

  return (
    <div className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-surface-900">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold uppercase tracking-wider">{item.name}</span>
        <span className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${pillStyle}`}>
          {item.status}
        </span>
      </div>
      <div className="mt-2 space-y-1 text-xs text-slate-600 dark:text-slate-400">
        {item.latencyMs !== undefined ? <p>Latency: {item.latencyMs}ms</p> : null}
        {item.model ? <p>Model: {item.model}</p> : null}
        {item.message ? <p className="truncate">{item.message}</p> : null}
      </div>
    </div>
  );
}

function StatusBadge({ status }: { status: 'SUCCEEDED' | 'DEGRADED' | 'FAILED' }) {
  const cls =
    status === 'SUCCEEDED'
      ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300'
      : status === 'DEGRADED'
        ? 'bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300'
        : 'bg-rose-100 text-rose-800 dark:bg-rose-500/15 dark:text-rose-300';
  return (
    <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${cls}`}>
      {status}
    </span>
  );
}

function ProviderFailuresCard({
  title,
  failures,
  onSelectRequestId,
}: {
  title: string;
  failures: ExternalApiCallRecord[];
  onSelectRequestId: (requestId: string) => void;
}) {
  return (
    <div className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-surface-900">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-700 dark:text-slate-200">
          {title} Failures
        </h3>
        <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-mono text-slate-600 dark:bg-surface-800 dark:text-slate-300">
          {failures.length}
        </span>
      </div>
      {failures.length === 0 ? (
        <p className="mt-3 text-xs text-slate-500 dark:text-slate-400">
          No recent {title} failures recorded.
        </p>
      ) : (
        <div className="mt-3 space-y-2">
          {failures.slice(0, 6).map((call) => (
            <div
              key={call.id}
              className="rounded border border-rose-200 bg-rose-50/70 p-2.5 text-xs dark:border-rose-900/50 dark:bg-rose-950/20"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono font-semibold text-slate-800 dark:text-slate-100">
                  {call.operation}
                </span>
                <span className="font-mono text-[10px] text-rose-700 dark:text-rose-300">
                  {call.timedOut ? 'TIMEOUT' : call.errorCode ?? call.status.toUpperCase()}
                  {call.httpStatus ? ` (${call.httpStatus})` : ''}
                </span>
              </div>
              <p className="mt-1 text-[11px] text-rose-800 dark:text-rose-200">
                {call.errorMessage ?? 'Upstream call failed'}
              </p>
              <div className="mt-1.5 flex flex-wrap items-center gap-2 font-mono text-[10px] text-slate-500 dark:text-slate-400">
                <span>{call.durationMs}ms</span>
                <span>attempts:{call.attemptCount}</span>
                {call.requestId && call.requestId !== 'system' ? (
                  <button
                    type="button"
                    onClick={() => onSelectRequestId(call.requestId)}
                    className="text-sky-600 hover:underline dark:text-sky-400"
                  >
                    req:{call.requestId.slice(0, 8)}
                  </button>
                ) : null}
                <span>{new Date(call.timestamp).toLocaleTimeString()}</span>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default function DeveloperDiagnosticsPage() {
  const { identity } = useIdentity();
  const [data, setData] = useState<DeveloperDiagnosticsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [incidentIdInput, setIncidentIdInput] = useState('');
  const [investigationIdInput, setInvestigationIdInput] = useState('');
  const [conversationIdInput, setConversationIdInput] = useState('');
  const [requestIdInput, setRequestIdInput] = useState('');
  const [timeWindow, setTimeWindow] = useState<DiagnosticsTimeWindow>('session');
  const [activeFilter, setActiveFilter] = useState<DeveloperDiagnosticsSearchFilter>({
    window: 'session',
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const inc = params.get('incidentId') ?? '';
    const inv = params.get('investigationId') ?? '';
    const conv = params.get('conversationId') ?? '';
    const req = params.get('requestId') ?? '';
    if (inc || inv || conv || req) {
      setIncidentIdInput(inc);
      setInvestigationIdInput(inv);
      setConversationIdInput(conv);
      setRequestIdInput(req);
      setTimeWindow('all');
      setActiveFilter({
        window: 'all',
        ...(inc ? { incidentId: inc } : {}),
        ...(inv ? { investigationId: inv } : {}),
        ...(conv ? { conversationId: conv } : {}),
        ...(req ? { requestId: req } : {}),
      });
    }
  }, []);

  const loadDiagnostics = useCallback(
    async (filterOverride?: DeveloperDiagnosticsSearchFilter) => {
      setLoading(true);
      setError(null);
      try {
        const res = await fetchDeveloperDiagnostics(
          filterOverride ?? activeFilter,
          { ...identity, role: 'sre' },
        );
        setData(res);
      } catch (err) {
        setError(
          err instanceof Error ? err.message : 'Failed to load developer diagnostics',
        );
      } finally {
        setLoading(false);
      }
    },
    [activeFilter, identity],
  );

  useEffect(() => {
    void loadDiagnostics();
  }, [loadDiagnostics]);

  function handleSearchSubmit(e: FormEvent) {
    e.preventDefault();
    const nextFilter: DeveloperDiagnosticsSearchFilter = {
      window: timeWindow,
      ...(incidentIdInput.trim() ? { incidentId: incidentIdInput.trim() } : {}),
      ...(investigationIdInput.trim()
        ? { investigationId: investigationIdInput.trim() }
        : {}),
      ...(conversationIdInput.trim()
        ? { conversationId: conversationIdInput.trim() }
        : {}),
      ...(requestIdInput.trim() ? { requestId: requestIdInput.trim() } : {}),
    };
    setActiveFilter(nextFilter);
  }

  function handleWindowChange(nextWindow: DiagnosticsTimeWindow) {
    setTimeWindow(nextWindow);
    setActiveFilter((prev) => ({ ...prev, window: nextWindow }));
  }

  function applyQuickFilter(patch: DeveloperDiagnosticsSearchFilter) {
    setIncidentIdInput(patch.incidentId ?? '');
    setInvestigationIdInput(patch.investigationId ?? '');
    setConversationIdInput(patch.conversationId ?? '');
    setRequestIdInput(patch.requestId ?? '');
    const nextWindow = patch.window ?? timeWindow;
    setTimeWindow(nextWindow);
    setActiveFilter({ ...patch, window: nextWindow });
  }

  function clearFilters() {
    setIncidentIdInput('');
    setInvestigationIdInput('');
    setConversationIdInput('');
    setRequestIdInput('');
    setTimeWindow('session');
    setActiveFilter({ window: 'session' });
  }

  const hasActiveFilter = Boolean(
    activeFilter.incidentId ||
      activeFilter.investigationId ||
      activeFilter.conversationId ||
      activeFilter.requestId,
  );

  return (
    <AppShell
      title="Developer Diagnostics"
      subtitle="Correlated failures, agent execution timeline, external API latency, provider faults, and OpenTelemetry trace spans"
      actions={
        <button
          type="button"
          onClick={() => void loadDiagnostics()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-surface-800 dark:text-slate-200"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh Telemetry
        </button>
      }
    >
      <div className="space-y-6">
        {error ? <ErrorBanner message={error} onRetry={() => void loadDiagnostics()} /> : null}

        {/* Correlation Search Bar */}
        <section className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-surface-900">
          <form onSubmit={handleSearchSubmit} className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
                <Search className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
                Correlation ID Search
              </div>
              <div className="flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                <ShieldAlert className="h-3.5 w-3.5" />
                <span>Restricted SRE / Developer View &middot; Secrets &amp; Prompts Redacted</span>
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <input
                type="text"
                value={incidentIdInput}
                onChange={(e) => setIncidentIdInput(e.target.value)}
                placeholder="Incident ID (UUID)"
                className="rounded-md border border-slate-200 bg-slate-50 px-3 py-1.5 font-mono text-xs text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-surface-950 dark:text-slate-100"
              />
              <input
                type="text"
                value={investigationIdInput}
                onChange={(e) => setInvestigationIdInput(e.target.value)}
                placeholder="Investigation ID (UUID)"
                className="rounded-md border border-slate-200 bg-slate-50 px-3 py-1.5 font-mono text-xs text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-surface-950 dark:text-slate-100"
              />
              <input
                type="text"
                value={conversationIdInput}
                onChange={(e) => setConversationIdInput(e.target.value)}
                placeholder="Conversation ID (UUID)"
                className="rounded-md border border-slate-200 bg-slate-50 px-3 py-1.5 font-mono text-xs text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-surface-950 dark:text-slate-100"
              />
              <input
                type="text"
                value={requestIdInput}
                onChange={(e) => setRequestIdInput(e.target.value)}
                placeholder="Request ID"
                className="rounded-md border border-slate-200 bg-slate-50 px-3 py-1.5 font-mono text-xs text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-surface-950 dark:text-slate-100"
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="submit"
                  className="inline-flex items-center gap-1.5 rounded-md bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-700"
                >
                  <Search className="h-3.5 w-3.5" />
                  Correlate Telemetry
                </button>
                {hasActiveFilter ? (
                  <button
                    type="button"
                    onClick={clearFilters}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-surface-800"
                  >
                    <X className="h-3.5 w-3.5" />
                    Clear Filter
                  </button>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="text-slate-500 dark:text-slate-400">Window:</span>
                {(
                  [
                    { key: 'session', label: 'Current App Uptime' },
                    { key: '15m', label: 'Last 15m' },
                    { key: '1h', label: 'Last 1h' },
                    { key: 'all', label: 'All History' },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.key}
                    type="button"
                    onClick={() => handleWindowChange(opt.key)}
                    className={`rounded-md border px-2.5 py-1 font-medium transition ${
                      timeWindow === opt.key
                        ? 'border-sky-500 bg-sky-50 text-sky-700 dark:border-sky-500/40 dark:bg-sky-500/15 dark:text-sky-300'
                        : 'border-slate-200 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-surface-800'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          </form>
        </section>

        {loading && !data ? (
          <LoadingState label="Collecting service health, traces, and failure telemetry..." />
        ) : data ? (
          <>
            {/* Live Current-Session Issue Summary */}
            {(() => {
              const totalProviderFailures =
                data.providerFailures.groq.length +
                data.providerFailures.hindsight.length +
                data.providerFailures.prometheus.length +
                data.providerFailures.loki.length;
              const currentIssueCount =
                totalProviderFailures +
                data.failedInvestigations.length +
                data.failedChatbotRequests.length +
                data.applicationErrors.length;
              const windowLabel =
                timeWindow === 'session'
                  ? `Current App Uptime (since ${
                      data.backend.startedAt
                        ? new Date(data.backend.startedAt).toLocaleTimeString()
                        : 'startup'
                    })`
                  : timeWindow === '15m'
                    ? 'Last 15 minutes'
                    : timeWindow === '1h'
                      ? 'Last 1 hour'
                      : 'All History';

              return (
                <section
                  className={`rounded-lg border p-4 text-xs ${
                    currentIssueCount === 0
                      ? 'border-emerald-200 bg-emerald-50/70 text-emerald-900 dark:border-emerald-900/50 dark:bg-emerald-950/20 dark:text-emerald-200'
                      : 'border-amber-200 bg-amber-50/70 text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/20 dark:text-amber-200'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-semibold">
                      {currentIssueCount === 0
                        ? `Healthy in ${windowLabel}: 0 failures across Groq, Hindsight, Prometheus, Loki, investigations, and chatbot.`
                        : `${currentIssueCount} issue event(s) in ${windowLabel}: ${data.failedInvestigations.length} failed investigation(s), ${data.failedChatbotRequests.length} chatbot failure(s), ${totalProviderFailures} provider failure(s), ${data.applicationErrors.length} error log(s).`}
                    </div>
                    <div className="font-mono text-[11px] opacity-80">
                      {data.backend.service} v{data.backend.version} &middot; Uptime{' '}
                      {data.backend.uptimeSeconds}s &middot; Checked{' '}
                      {new Date(data.timestamp).toLocaleTimeString()}
                    </div>
                  </div>
                </section>
              );
            })()}

            <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
              <ConnectivityCard item={data.connectivity.database} />
              <ConnectivityCard item={data.connectivity.groq} />
              <ConnectivityCard item={data.connectivity.hindsight} />
              <ConnectivityCard item={data.connectivity.prometheus} />
              <ConnectivityCard item={data.connectivity.loki} />
            </section>

            {/* External API Latency Summary */}
            <section className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-surface-900">
              <h2 className="text-sm font-semibold">External API Latency &amp; Reliability</h2>
              {data.externalApiLatency.length === 0 ? (
                <div className="mt-3">
                  <EmptyState
                    title="No external API telemetry in window"
                    description="Invoke an investigation or chatbot turn to record Groq, Hindsight, Prometheus, and Loki latencies."
                  />
                </div>
              ) : (
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 text-slate-500 dark:border-slate-800 dark:text-slate-400">
                        <th className="py-2 pr-4 font-medium">Provider</th>
                        <th className="py-2 pr-4 font-medium">Calls</th>
                        <th className="py-2 pr-4 font-medium">Errors</th>
                        <th className="py-2 pr-4 font-medium">Timeouts</th>
                        <th className="py-2 pr-4 font-medium">Avg</th>
                        <th className="py-2 font-medium">P95</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 font-mono dark:divide-slate-800">
                      {data.externalApiLatency.map((row) => (
                        <tr key={row.provider}>
                          <td className="py-2 pr-4 font-semibold uppercase">{row.provider}</td>
                          <td className="py-2 pr-4">{row.totalCalls}</td>
                          <td className={`py-2 pr-4 ${row.errorCount > 0 ? 'text-rose-600 dark:text-rose-400 font-semibold' : ''}`}>
                            {row.errorCount}
                          </td>
                          <td className="py-2 pr-4">{row.timeoutCount}</td>
                          <td className="py-2 pr-4">{row.avgDurationMs}ms</td>
                          <td className="py-2">{row.p95DurationMs}ms</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {/* Provider-specific Failures */}
            <section className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
              <ProviderFailuresCard
                title="Groq"
                failures={data.providerFailures.groq}
                onSelectRequestId={(id) => applyQuickFilter({ requestId: id })}
              />
              <ProviderFailuresCard
                title="Hindsight"
                failures={data.providerFailures.hindsight}
                onSelectRequestId={(id) => applyQuickFilter({ requestId: id })}
              />
              <ProviderFailuresCard
                title="Prometheus"
                failures={data.providerFailures.prometheus}
                onSelectRequestId={(id) => applyQuickFilter({ requestId: id })}
              />
              <ProviderFailuresCard
                title="Loki"
                failures={data.providerFailures.loki}
                onSelectRequestId={(id) => applyQuickFilter({ requestId: id })}
              />
            </section>

            {/* Failed Investigations & Failed Chatbot Requests */}
            <section className="grid gap-6 lg:grid-cols-2">
              <div className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-surface-900">
                <h2 className="text-sm font-semibold">Failed / Degraded Investigations</h2>
                {data.failedInvestigations.length === 0 ? (
                  <div className="mt-3">
                    <EmptyState
                      title="No failed investigations matching filter"
                      description="Investigations completed cleanly across every pipeline stage."
                    />
                  </div>
                ) : (
                  <div className="mt-3 space-y-2.5">
                    {data.failedInvestigations.map((inv) => (
                      <div
                        key={inv.id}
                        className="rounded border border-slate-200 bg-slate-50 p-3 text-xs dark:border-slate-800 dark:bg-surface-950"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <Link
                            href={`/incidents/${inv.incidentId}`}
                            className="font-mono font-semibold text-sky-600 hover:underline dark:text-sky-400"
                          >
                            Incident: {inv.incidentId}
                          </Link>
                          <InvestigationStatusBadge status={inv.status} />
                        </div>
                        {inv.failingStage ? (
                          <p className="mt-1.5 font-mono text-[11px] font-semibold text-rose-700 dark:text-rose-300">
                            Failing Stage: {inv.failingStage}
                            {inv.failingErrorCode ? ` (${inv.failingErrorCode})` : ''}
                          </p>
                        ) : null}
                        {inv.degradedStages.length > 0 ? (
                          <p className="mt-1 text-[11px] text-amber-700 dark:text-amber-300">
                            Degraded Stages: {inv.degradedStages.join(', ')}
                          </p>
                        ) : null}
                        {inv.failureMessages.length > 0 ? (
                          <p className="mt-1 text-[11px] text-slate-700 dark:text-slate-300">
                            {inv.failureMessages.join(' | ')}
                          </p>
                        ) : null}
                        <div className="mt-2 flex items-center justify-between text-[10px] text-slate-500">
                          <span className="font-mono">Investigation: {inv.id}</span>
                          <button
                            type="button"
                            onClick={() => applyQuickFilter({ investigationId: inv.id })}
                            className="font-medium text-sky-600 hover:underline dark:text-sky-400"
                          >
                            Correlate Investigation
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-surface-900">
                <h2 className="text-sm font-semibold">Failed / Degraded Chatbot Requests</h2>
                {data.failedChatbotRequests.length === 0 ? (
                  <div className="mt-3">
                    <EmptyState
                      title="No failed chatbot requests matching filter"
                      description="All recent conversational turns executed cleanly."
                    />
                  </div>
                ) : (
                  <div className="mt-3 space-y-2.5">
                    {data.failedChatbotRequests.map((chatErr) => (
                      <div
                        key={chatErr.id}
                        className="rounded border border-slate-200 bg-slate-50 p-3 text-xs dark:border-slate-800 dark:bg-surface-950"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-mono font-semibold text-slate-800 dark:text-slate-200">
                            Conversation: {chatErr.conversationId.slice(0, 14)}...
                          </span>
                          <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-500/15 dark:text-amber-300">
                            {chatErr.degradedSources.join(', ') || 'degraded'}
                          </span>
                        </div>
                        <p className="mt-1.5 text-[11px] text-rose-700 dark:text-rose-300">
                          {chatErr.summary}
                        </p>
                        <div className="mt-2 flex items-center justify-between text-[10px] text-slate-500">
                          <span>{new Date(chatErr.createdAt).toLocaleString()}</span>
                          <button
                            type="button"
                            onClick={() =>
                              applyQuickFilter({ conversationId: chatErr.conversationId })
                            }
                            className="font-medium text-sky-600 hover:underline dark:text-sky-400"
                          >
                            Correlate Conversation
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </section>

            {/* Agent Execution Timeline */}
            <section className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-surface-900">
              <h2 className="text-sm font-semibold">Agent Execution Timeline</h2>
              {data.agentExecutions.length === 0 ? (
                <div className="mt-3">
                  <EmptyState
                    title="No recorded agent executions matching filter"
                    description="Run an investigation or chat interaction to inspect per-agent execution timings and failure status."
                  />
                </div>
              ) : (
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 text-slate-500 dark:border-slate-800 dark:text-slate-400">
                        <th className="py-2 pr-3 font-medium">Agent / Operation</th>
                        <th className="py-2 pr-3 font-medium">Status</th>
                        <th className="py-2 pr-3 font-medium">Duration</th>
                        <th className="py-2 pr-3 font-medium">Input Ref</th>
                        <th className="py-2 pr-3 font-medium">Correlation</th>
                        <th className="py-2 font-medium">Error</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                      {data.agentExecutions.map((exec) => (
                        <tr key={exec.id} className="align-top">
                          <td className="py-2.5 pr-3">
                            <p className="font-mono font-semibold text-slate-800 dark:text-slate-100">
                              {exec.agentName}
                            </p>
                            <p className="font-mono text-[11px] text-slate-500">{exec.operation}</p>
                          </td>
                          <td className="py-2.5 pr-3">
                            <StatusBadge status={exec.outputStatus} />
                          </td>
                          <td className="py-2.5 pr-3 font-mono text-[11px]">
                            {exec.durationMs}ms
                          </td>
                          <td className="py-2.5 pr-3 font-mono text-[11px] text-slate-600 dark:text-slate-300">
                            {exec.inputReference}
                          </td>
                          <td className="py-2.5 pr-3 font-mono text-[10px] text-slate-500 space-y-0.5">
                            {exec.requestId && exec.requestId !== 'system' ? (
                              <div>
                                <button
                                  type="button"
                                  onClick={() => applyQuickFilter({ requestId: exec.requestId })}
                                  className="text-sky-600 hover:underline dark:text-sky-400"
                                >
                                  req:{exec.requestId.slice(0, 8)}
                                </button>
                              </div>
                            ) : null}
                            {exec.investigationId ? (
                              <div>
                                <button
                                  type="button"
                                  onClick={() =>
                                    applyQuickFilter({ investigationId: exec.investigationId! })
                                  }
                                  className="text-sky-600 hover:underline dark:text-sky-400"
                                >
                                  inv:{exec.investigationId.slice(0, 8)}
                                </button>
                              </div>
                            ) : null}
                            {exec.traceId && exec.traceId !== 'none' ? (
                              <div>trace:{exec.traceId.slice(0, 8)}</div>
                            ) : null}
                          </td>
                          <td className="py-2.5 text-[11px] text-rose-700 dark:text-rose-300">
                            {exec.errorCode ? (
                              <span className="font-mono font-semibold">{exec.errorCode}: </span>
                            ) : null}
                            {exec.errorMessage ?? '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {/* Recent Sanitized Application Errors & OpenTelemetry Trace Spans */}
            <section className="grid gap-6 lg:grid-cols-2">
              <div className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-surface-900">
                <h2 className="text-sm font-semibold">Recent Application Errors</h2>
                {data.applicationErrors.length === 0 ? (
                  <div className="mt-3">
                    <EmptyState
                      title="No application errors matching filter"
                      description="Structured error logs are clear."
                    />
                  </div>
                ) : (
                  <div className="mt-3 space-y-2">
                    {data.applicationErrors.slice(0, 20).map((errItem) => (
                      <div
                        key={errItem.id}
                        className="rounded border border-slate-200 bg-slate-50 p-3 text-xs dark:border-slate-800 dark:bg-surface-950"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono font-semibold">{errItem.component}</span>
                          {errItem.errorCode ? (
                            <span className="rounded bg-rose-100 px-2 py-0.5 font-mono text-[10px] text-rose-800 dark:bg-rose-500/15 dark:text-rose-300">
                              {errItem.errorCode}
                            </span>
                          ) : null}
                        </div>
                        <p className="mt-1 text-rose-700 dark:text-rose-300">{errItem.message}</p>
                        <div className="mt-1.5 flex flex-wrap gap-3 font-mono text-[10px] text-slate-500">
                          <span>req:{errItem.requestId}</span>
                          {errItem.traceId !== 'none' ? <span>trace:{errItem.traceId.slice(0, 12)}</span> : null}
                          <span>{new Date(errItem.timestamp).toLocaleString()}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-surface-900">
                <h2 className="text-sm font-semibold">OpenTelemetry Trace Spans</h2>
                {data.traceSpans.length === 0 ? (
                  <div className="mt-3">
                    <EmptyState
                      title="No trace spans captured matching filter"
                      description="Distributed trace spans are emitted automatically for every agent stage and external API call."
                    />
                  </div>
                ) : (
                  <div className="mt-3 space-y-2">
                    {data.traceSpans.slice(0, 20).map((span) => (
                      <div
                        key={`${span.traceId}-${span.spanId}`}
                        className="rounded border border-slate-200 bg-slate-50 p-3 text-xs dark:border-slate-800 dark:bg-surface-950"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono font-semibold">{span.name}</span>
                          <span
                            className={`rounded-full px-2 py-0.5 font-mono text-[10px] ${
                              span.status === 'ERROR'
                                ? 'bg-rose-100 text-rose-800 dark:bg-rose-500/15 dark:text-rose-300'
                                : 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300'
                            }`}
                          >
                            {span.status} &middot; {span.durationMs}ms
                          </span>
                        </div>
                        <div className="mt-1 flex flex-wrap gap-3 font-mono text-[10px] text-slate-500">
                          <span>trace:{span.traceId.slice(0, 12)}</span>
                          <span>span:{span.spanId.slice(0, 8)}</span>
                          {typeof span.attributes['opsmemory.request_id'] === 'string' ? (
                            <span>req:{span.attributes['opsmemory.request_id'].slice(0, 8)}</span>
                          ) : null}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </section>
          </>
        ) : null}
      </div>
    </AppShell>
  );
}
