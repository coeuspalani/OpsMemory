'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import {
  ArrowLeft,
  Loader2,
  MessageSquare,
  Play,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import {
  EngineeringFeedback,
  Incident,
  IncidentHistoryEntry,
  Investigation,
  InvestigationStep,
} from '@opsmemory/shared';
import { AppShell } from '@/components/AppShell';
import { EngineerFeedbackForm } from '@/components/EngineerFeedbackForm';
import {
  IncidentStatusBadge,
  InvestigationStatusBadge,
  SeverityBadge,
  VerificationBadge,
} from '@/components/ui/Badges';
import {
  DegradedBanner,
  EmptyState,
  ErrorBanner,
  LoadingState,
} from '@/components/ui/States';
import { useIdentity } from '@/context/IdentityContext';
import {
  fetchIncidentDetail,
  fetchIncidentInvestigations,
  fetchInvestigationDetail,
  resumeInvestigation,
  startIncidentInvestigation,
} from '@/lib/api-client';

export default function IncidentDetailPage() {
  const params = useParams<{ id: string }>();
  const incidentId = params.id;
  const { identity } = useIdentity();

  const [incident, setIncident] = useState<Incident | null>(null);
  const [history, setHistory] = useState<IncidentHistoryEntry[]>([]);
  const [investigation, setInvestigation] = useState<Investigation | null>(null);
  const [timeline, setTimeline] = useState<InvestigationStep[]>([]);
  const [feedback, setFeedback] = useState<EngineeringFeedback[]>([]);
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [detail, invList] = await Promise.all([
        fetchIncidentDetail(incidentId),
        fetchIncidentInvestigations(incidentId),
      ]);
      setIncident(detail.incident);
      setHistory(detail.history);

      const latest = invList[0];
      if (latest) {
        const invDetail = await fetchInvestigationDetail(latest.id);
        setInvestigation(invDetail.investigation);
        setTimeline(invDetail.timeline);
        setFeedback(invDetail.feedback);
      } else {
        setInvestigation(null);
        setTimeline([]);
        setFeedback([]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load incident details');
    } finally {
      setLoading(false);
    }
  }, [incidentId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleStartInvestigation = async () => {
    setActionLoading(true);
    setError(null);
    try {
      await startIncidentInvestigation(incidentId, {
        tenantId: identity.tenantId,
        userId: identity.userId,
      });
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to run investigation');
    } finally {
      setActionLoading(false);
    }
  };

  const handleResumeInvestigation = async () => {
    if (!investigation) return;
    setActionLoading(true);
    setError(null);
    try {
      await resumeInvestigation(investigation.id, {
        tenantId: identity.tenantId,
        userId: identity.userId,
      });
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to resume investigation');
    } finally {
      setActionLoading(false);
    }
  };

  const diag = investigation?.diagnosticResult ?? null;
  const mem = investigation?.memoryRetrievalResult ?? null;
  const rca = investigation?.rcaResult ?? null;
  const resPlan = investigation?.resolutionPlan ?? null;

  return (
    <AppShell
      title={incident ? `${incident.incidentCode}: ${incident.title}` : 'Incident Details'}
      subtitle={
        incident
          ? `${incident.serviceName} · ${incident.environment} · Detected ${new Date(incident.startedAt).toLocaleString()}`
          : 'Loading incident context...'
      }
      actions={
        <div className="flex items-center gap-2">
          <Link
            href="/incidents"
            className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-surface-800 dark:text-slate-200"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Back
          </Link>
          <Link
            href={`/chat?incidentId=${incidentId}`}
            className="inline-flex items-center gap-1.5 rounded-md bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-700"
          >
            <MessageSquare className="h-3.5 w-3.5" />
            Open in AI Copilot
          </Link>
        </div>
      }
    >
      <div className="space-y-6">
        {error ? <ErrorBanner message={error} onRetry={() => void loadAll()} /> : null}

        {loading && !incident ? (
          <LoadingState label="Loading incident investigation..." />
        ) : !incident ? (
          <EmptyState
            title="Incident not found"
            description="Verify the incident ID or return to Incident Management."
          />
        ) : (
          <>
            {/* Summary & Investigation Controls */}
            <section className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-surface-900">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <SeverityBadge severity={incident.severity} />
                    <IncidentStatusBadge status={incident.status} />
                    <span className="rounded bg-slate-100 px-2 py-0.5 font-mono text-[11px] text-slate-700 dark:bg-surface-800 dark:text-slate-300">
                      {incident.serviceName}
                    </span>
                    <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                      Fingerprint: {incident.fingerprint}
                    </span>
                  </div>
                  <p className="text-sm text-slate-700 dark:text-slate-300">
                    {incident.description}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void loadAll()}
                    className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-surface-800 dark:text-slate-200"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    Refresh
                  </button>
                  {!investigation ? (
                    <button
                      type="button"
                      disabled={actionLoading}
                      onClick={() => void handleStartInvestigation()}
                      className="inline-flex items-center gap-1.5 rounded-md bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-700 disabled:opacity-50"
                    >
                      {actionLoading ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Play className="h-3.5 w-3.5" />
                      )}
                      Run Investigation
                    </button>
                  ) : investigation.degradedStages.length > 0 ? (
                    <button
                      type="button"
                      disabled={actionLoading}
                      onClick={() => void handleResumeInvestigation()}
                      className="inline-flex items-center gap-1.5 rounded-md border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200"
                    >
                      {actionLoading ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <RotateCcw className="h-3.5 w-3.5" />
                      )}
                      Resume Degraded Investigation
                    </button>
                  ) : null}
                </div>
              </div>

              {investigation && investigation.degradedStages.length > 0 ? (
                <div className="mt-4">
                  <DegradedBanner
                    title={`Degraded Investigation Stages: ${investigation.degradedStages.join(', ')}`}
                    message={
                      investigation.failureMessages.join(' | ') ||
                      'Some telemetry or AI backends were unavailable.'
                    }
                  />
                </div>
              ) : null}
            </section>

            {/* Timeline (Incident History + Orchestrator Step Timeline) */}
            <section className="grid gap-6 lg:grid-cols-2">
              <div className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-surface-900">
                <h2 className="text-sm font-semibold">Incident Event Timeline</h2>
                {history.length === 0 ? (
                  <p className="mt-3 text-xs text-slate-500">No history events recorded.</p>
                ) : (
                  <ol className="mt-3 space-y-2.5 border-l border-slate-200 pl-4 dark:border-slate-700">
                    {history.map((entry) => (
                      <li key={entry.id} className="text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono text-[11px] font-semibold text-sky-600 dark:text-sky-400">
                            {entry.eventType}
                          </span>
                          <span className="text-[11px] text-slate-400">
                            {new Date(entry.createdAt).toLocaleTimeString()}
                          </span>
                        </div>
                        <p className="mt-0.5 text-slate-700 dark:text-slate-300">{entry.message}</p>
                      </li>
                    ))}
                  </ol>
                )}
              </div>

              <div className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-surface-900">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-semibold">Investigation Pipeline Timeline</h2>
                  {investigation ? (
                    <InvestigationStatusBadge status={investigation.status} />
                  ) : null}
                </div>
                {timeline.length === 0 ? (
                  <p className="mt-3 text-xs text-slate-500">
                    No investigation has run for this incident yet.
                  </p>
                ) : (
                  <div className="mt-3 space-y-2">
                    {timeline.map((step) => (
                      <div
                        key={step.id}
                        className="rounded border border-slate-200 bg-slate-50 p-2.5 text-xs dark:border-slate-800 dark:bg-surface-950"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono font-semibold">{step.stepType}</span>
                          <div className="flex items-center gap-2">
                            {step.durationMs !== null ? (
                              <span className="font-mono text-[11px] text-slate-400">
                                {step.durationMs}ms
                              </span>
                            ) : null}
                            <InvestigationStatusBadge status={step.status} />
                          </div>
                        </div>
                        {step.summary ? (
                          <p className="mt-1 text-[11px] text-slate-600 dark:text-slate-300">
                            {step.summary}
                          </p>
                        ) : null}
                        {step.errorMessage ? (
                          <p className="mt-1 text-[11px] text-rose-600 dark:text-rose-400">
                            Error: {step.errorMessage}
                          </p>
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </section>

            {/* Diagnostic Findings: Metrics + Logs */}
            {diag ? (
              <section className="space-y-4 rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-surface-900">
                <h2 className="text-sm font-semibold">Diagnostic Findings (Prometheus &amp; Loki)</h2>
                <p className="whitespace-pre-line text-xs text-slate-600 dark:text-slate-300">
                  {diag.diagnosticSummary}
                </p>

                {diag.observedAnomalies.length > 0 ? (
                  <div className="grid gap-3 md:grid-cols-2">
                    {diag.observedAnomalies.map((anomaly, idx) => (
                      <div
                        key={`${anomaly.code}-${idx}`}
                        className="rounded border border-amber-200 bg-amber-50 p-3 text-xs dark:border-amber-500/30 dark:bg-amber-500/10"
                      >
                        <div className="flex items-center justify-between font-semibold">
                          <span className="font-mono">{anomaly.code}</span>
                          <span>{anomaly.observedValue}</span>
                        </div>
                        <p className="mt-1 text-[11px]">{anomaly.description}</p>
                        <p className="mt-0.5 text-[10px] opacity-80">
                          Baseline/Threshold: {anomaly.baselineOrThreshold}
                        </p>
                      </div>
                    ))}
                  </div>
                ) : null}

                {/* Metrics Table */}
                <div className="overflow-x-auto rounded border border-slate-200 dark:border-slate-800">
                  <table className="min-w-full divide-y divide-slate-200 text-left text-xs dark:divide-slate-800">
                    <thead className="bg-slate-50 text-[11px] uppercase text-slate-500 dark:bg-surface-950 dark:text-slate-400">
                      <tr>
                        <th className="px-3 py-2">Metric</th>
                        <th className="px-3 py-2">Current</th>
                        <th className="px-3 py-2">Baseline Avg</th>
                        <th className="px-3 py-2">Delta</th>
                        <th className="px-3 py-2">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                      {diag.metricsRetrieved.map((m) => (
                        <tr key={m.metricName}>
                          <td className="px-3 py-2 font-mono">{m.metricName}</td>
                          <td className="px-3 py-2 font-mono">
                            {m.currentValue !== null ? `${m.currentValue}${m.unit}` : '—'}
                          </td>
                          <td className="px-3 py-2 font-mono">
                            {m.baselineAverage !== null ? `${m.baselineAverage}${m.unit}` : '—'}
                          </td>
                          <td className="px-3 py-2 font-mono">
                            {m.deltaPercent !== null ? `${m.deltaPercent}%` : '—'}
                          </td>
                          <td className="px-3 py-2">
                            <InvestigationStatusBadge
                              status={
                                m.status === 'ok'
                                  ? 'SUCCEEDED'
                                  : m.status === 'no_data'
                                    ? 'PENDING'
                                    : 'FAILED'
                              }
                            />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {/* Log Evidence */}
                <div>
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    Log Evidence ({diag.relevantLogEntries.length})
                  </h3>
                  {diag.relevantLogEntries.length === 0 ? (
                    <p className="mt-2 text-xs text-slate-500">
                      No matching Loki log entries returned for this window.
                    </p>
                  ) : (
                    <div className="mt-2 max-h-60 space-y-1.5 overflow-y-auto rounded border border-slate-200 bg-slate-950 p-3 font-mono text-[11px] text-slate-200 dark:border-slate-800">
                      {diag.relevantLogEntries.slice(0, 25).map((entry, idx) => (
                        <div key={`${entry.timestamp}-${idx}`} className="leading-relaxed">
                          <span className="text-slate-400">{entry.timestamp}</span>{' '}
                          <span className="text-rose-400">[{entry.level}]</span>{' '}
                          <span>{entry.message}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </section>
            ) : null}

            {/* Historical Memories */}
            {mem ? (
              <section className="space-y-3 rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-surface-900">
                <h2 className="text-sm font-semibold">Historical Memories (Hindsight)</h2>
                <p className="text-xs text-slate-600 dark:text-slate-300">
                  {mem.retrievalSummary}
                </p>
                {mem.retrievedMemories.length === 0 ? (
                  <p className="text-xs text-slate-500">No historical memories retrieved.</p>
                ) : (
                  <div className="space-y-2.5">
                    {mem.retrievedMemories.map((item) => (
                      <div
                        key={item.memoryId}
                        className="rounded border border-slate-200 bg-slate-50 p-3 text-xs dark:border-slate-800 dark:bg-surface-950"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <VerificationBadge verification={item.verificationStatus} />
                            {item.historicalIncidentId ? (
                              <span className="font-mono text-[11px] text-slate-500">
                                Incident: {item.historicalIncidentId}
                              </span>
                            ) : null}
                          </div>
                          <span className="font-mono text-[11px] text-slate-500">
                            Relevance: {Math.round(item.relevanceScore * 100)}%
                          </span>
                        </div>
                        {item.confirmedRootCause ? (
                          <p className="mt-1.5 font-medium">
                            Confirmed Root Cause: {item.confirmedRootCause}
                          </p>
                        ) : null}
                        {item.historicalResolution ? (
                          <p className="mt-1 text-slate-600 dark:text-slate-300">
                            Resolution: {item.historicalResolution}
                          </p>
                        ) : null}
                        {item.cautionNotice ? (
                          <p className="mt-1 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                            {item.cautionNotice}
                          </p>
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
              </section>
            ) : null}

            {/* Ranked Root Causes & Recommended Troubleshooting Steps */}
            <section className="grid gap-6 lg:grid-cols-2">
              <div className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-surface-900">
                <h2 className="text-sm font-semibold">Ranked Root Causes</h2>
                {!rca ? (
                  <p className="mt-3 text-xs text-slate-500">
                    Run investigation to generate ranked root-cause hypotheses.
                  </p>
                ) : (
                  <div className="mt-3 space-y-3">
                    <div className="rounded border border-slate-200 bg-slate-50 p-3 text-xs dark:border-slate-800 dark:bg-surface-950">
                      <span className="font-semibold">
                        Overall Confidence: {Math.round(rca.overallConfidence.score * 100)}% (
                        {rca.overallConfidence.level})
                      </span>
                      <p className="mt-1 text-slate-600 dark:text-slate-300">
                        {rca.analysisSummary}
                      </p>
                    </div>
                    {rca.rankedHypotheses.map((hyp) => (
                      <div
                        key={hyp.rank}
                        className="rounded border border-slate-200 p-3 text-xs dark:border-slate-800"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold">
                            #{hyp.rank} {hyp.title}
                          </span>
                          <span className="font-mono text-[11px] text-sky-600 dark:text-sky-400">
                            {Math.round(hyp.confidence.score * 100)}% ({hyp.confidence.level})
                          </span>
                        </div>
                        <p className="mt-1 text-slate-600 dark:text-slate-300">
                          {hyp.explanation}
                        </p>
                        {hyp.supportingEvidence.length > 0 ? (
                          <p className="mt-1.5 text-[11px] text-emerald-700 dark:text-emerald-300">
                            Supporting: {hyp.supportingEvidence.join('; ')}
                          </p>
                        ) : null}
                        {hyp.contradictingEvidence.length > 0 ? (
                          <p className="mt-1 text-[11px] text-rose-700 dark:text-rose-300">
                            Contradicting: {hyp.contradictingEvidence.join('; ')}
                          </p>
                        ) : null}
                        <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                          History Assessment: {hyp.historicalRelevanceAssessment}
                        </p>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-surface-900">
                <h2 className="text-sm font-semibold">Recommended Troubleshooting Steps</h2>
                {!resPlan ? (
                  <p className="mt-3 text-xs text-slate-500">
                    Run investigation to generate prioritized safe troubleshooting actions.
                  </p>
                ) : (
                  <div className="mt-3 space-y-3">
                    <div className="rounded border border-sky-200 bg-sky-50 px-3 py-2 text-[11px] text-sky-900 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-200">
                      Engineer approval required for remediation. No autonomous changes executed.
                    </div>
                    {resPlan.recommendedActions.map((act) => (
                      <div
                        key={act.order}
                        className="rounded border border-slate-200 p-3 text-xs dark:border-slate-800"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-semibold">
                            {act.order}. {act.title}
                          </span>
                          <div className="flex items-center gap-1.5 font-mono text-[10px]">
                            <span className="rounded bg-slate-100 px-1.5 py-0.5 dark:bg-surface-800">
                              {act.actionType}
                            </span>
                            <span className="rounded bg-slate-100 px-1.5 py-0.5 dark:bg-surface-800">
                              Risk: {act.riskLevel}
                            </span>
                            <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300">
                              {act.reversible ? 'Reversible' : 'Manual Rollback'}
                            </span>
                          </div>
                        </div>
                        <p className="mt-1 text-slate-700 dark:text-slate-200">
                          {act.stepDescription}
                        </p>
                        <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                          Why: {act.whyRecommended}
                        </p>
                        <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                          Verify: {act.verificationChecks.join(' | ')}
                        </p>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </section>

            {/* Engineer Feedback */}
            {investigation ? (
              <section className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-surface-900">
                <h2 className="mb-3 text-sm font-semibold">
                  Engineer Feedback &amp; Continuous Learning
                </h2>
                <EngineerFeedbackForm
                  investigationId={investigation.id}
                  proposedRootCause={investigation.hypothesis}
                  existingFeedback={feedback}
                  onSubmitted={loadAll}
                />
              </section>
            ) : null}
          </>
        )}
      </div>
    </AppShell>
  );
}
