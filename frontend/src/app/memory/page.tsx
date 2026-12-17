'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { Brain, Loader2, Search, Sparkles } from 'lucide-react';
import {
  EngineeringFeedback,
  MemoryVerificationResult,
  RecallMemoryResult,
  ReflectMemoryResult,
} from '@opsmemory/shared';
import { AppShell } from '@/components/AppShell';
import { VerificationBadge } from '@/components/ui/Badges';
import {
  DegradedBanner,
  EmptyState,
  ErrorBanner,
  LoadingState,
} from '@/components/ui/States';
import { useIdentity } from '@/context/IdentityContext';
import { fetchMemories, reflectMemoryPatterns } from '@/lib/api-client';

type MemoryFilterTab =
  | 'all'
  | 'verified'
  | 'unsuccessful'
  | 'unconfirmed'
  | 'feedback';

export default function MemoryExplorerPage() {
  const { identity } = useIdentity();
  const [query, setQuery] = useState('database connection pool error');
  const [serviceFilter, setServiceFilter] = useState('');
  const [activeTab, setActiveTab] = useState<MemoryFilterTab>('all');

  const [recall, setRecall] = useState<RecallMemoryResult | null>(null);
  const [feedbackHistory, setFeedbackHistory] = useState<EngineeringFeedback[]>([]);
  const [reflectionTopic, setReflectionTopic] = useState(
    'Recurring database connection failures and failed troubleshooting steps',
  );
  const [reflection, setReflection] = useState<ReflectMemoryResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [reflecting, setReflecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadMemories = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await fetchMemories(
        query,
        { tenantId: identity.tenantId, userId: identity.userId },
        serviceFilter,
      );
      setRecall(data.recall);
      setFeedbackHistory(data.feedbackHistory);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to query Hindsight memories');
    } finally {
      setLoading(false);
    }
  }, [query, serviceFilter, identity.tenantId, identity.userId]);

  useEffect(() => {
    void loadMemories();
  }, [loadMemories]);

  const handleReflect = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reflectionTopic.trim()) return;
    setReflecting(true);
    setError(null);
    try {
      const res = await reflectMemoryPatterns(
        reflectionTopic,
        { tenantId: identity.tenantId, userId: identity.userId },
        serviceFilter,
      );
      setReflection(res.reflection);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Pattern reflection failed');
    } finally {
      setReflecting(false);
    }
  };

  const displayedMemories = (() => {
    if (!recall) return [];
    if (activeTab === 'verified') return recall.verifiedSuccesses;
    if (activeTab === 'unsuccessful') return recall.unsuccessfulAttempts;
    if (activeTab === 'unconfirmed') return recall.unverifiedHypotheses;
    return recall.memories;
  })();

  return (
    <AppShell
      title="Memory Explorer"
      subtitle={`Tenant bank: ${recall?.bankId ?? `opsmemory-tenant-${identity.tenantId}`}`}
    >
      <div className="space-y-6">
        {error ? <ErrorBanner message={error} onRetry={() => void loadMemories()} /> : null}

        {recall?.degraded ? (
          <DegradedBanner
            title="Hindsight Memory Engine Degraded"
            message={
              recall.degradedReason ??
              'Hindsight is unavailable; showing PostgreSQL verified feedback history only.'
            }
          />
        ) : null}

        {/* Search Bar */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void loadMemories();
          }}
          className="flex flex-wrap items-center gap-3 rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-surface-900"
        >
          <div className="flex flex-1 items-center gap-2">
            <Search className="h-4 w-4 text-slate-400" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search symptoms, root causes, resolutions..."
              className="w-full rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs dark:border-slate-700 dark:bg-surface-950"
            />
          </div>
          <input
            type="text"
            value={serviceFilter}
            onChange={(e) => setServiceFilter(e.target.value)}
            placeholder="Filter service (optional)"
            className="w-48 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs dark:border-slate-700 dark:bg-surface-950"
          />
          <button
            type="submit"
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-md bg-sky-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-sky-700 disabled:opacity-50"
          >
            {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            Query Hindsight
          </button>
        </form>

        {/* Tabs */}
        <div className="flex flex-wrap gap-2">
          {[
            { id: 'all', label: `All Retrieved (${recall?.memories.length ?? 0})` },
            { id: 'verified', label: `Verified Resolutions (${recall?.verifiedSuccesses.length ?? 0})` },
            { id: 'unsuccessful', label: `Unsuccessful Attempts (${recall?.unsuccessfulAttempts.length ?? 0})` },
            { id: 'unconfirmed', label: `Unconfirmed (${recall?.unverifiedHypotheses.length ?? 0})` },
            { id: 'feedback', label: `Feedback Audit (${feedbackHistory.length})` },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id as MemoryFilterTab)}
              className={`rounded-md border px-3 py-1.5 text-xs font-medium transition ${
                activeTab === tab.id
                  ? 'border-sky-600 bg-sky-50 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300'
                  : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-800 dark:bg-surface-900 dark:text-slate-300'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* Memory List or Feedback Audit */}
        {loading ? (
          <LoadingState label="Querying Hindsight memory bank..." />
        ) : activeTab === 'feedback' ? (
          feedbackHistory.length === 0 ? (
            <EmptyState
              title="No engineer feedback recorded yet"
              description="Submit verified root causes and outcomes from an incident investigation to populate this audit log."
            />
          ) : (
            <div className="space-y-3">
              {feedbackHistory.map((fb) => (
                <div
                  key={fb.id}
                  className="rounded-lg border border-slate-200 bg-white p-4 text-xs dark:border-slate-800 dark:bg-surface-900"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <VerificationBadge
                        verification={
                          fb.verifiedSuccess
                            ? MemoryVerificationResult.VERIFIED_SUCCESS
                            : MemoryVerificationResult.VERIFIED_UNSUCCESSFUL
                        }
                      />
                      <Link
                        href={`/incidents/${fb.incidentId}`}
                        className="font-mono text-[11px] text-sky-600 hover:underline dark:text-sky-400"
                      >
                        Incident: {fb.incidentId}
                      </Link>
                    </div>
                    <span className="text-[11px] text-slate-500">
                      {fb.submittedBy} &middot; {new Date(fb.createdAt).toLocaleString()}
                    </span>
                  </div>
                  <p className="mt-2 font-medium">
                    Root Cause ({fb.rootCauseDecision}): {fb.verifiedRootCause ?? '—'}
                  </p>
                  <p className="mt-1 text-slate-600 dark:text-slate-300">{fb.resolutionNotes}</p>
                </div>
              ))}
            </div>
          )
        ) : displayedMemories.length === 0 ? (
          <EmptyState
            title="No memories found for this query"
            description="Submit verified engineer feedback on investigations or teach OpsMemory operational knowledge in the AI Copilot."
          />
        ) : (
          <div className="space-y-3">
            {displayedMemories.map((mem) => (
              <div
                key={mem.id}
                className="rounded-lg border border-slate-200 bg-white p-4 text-xs dark:border-slate-800 dark:bg-surface-900"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <VerificationBadge verification={mem.verificationResult} />
                    {mem.affectedService ? (
                      <span className="rounded bg-slate-100 px-2 py-0.5 font-mono text-[11px] dark:bg-surface-800">
                        {mem.affectedService}
                      </span>
                    ) : null}
                    {mem.incidentId && !mem.incidentId.startsWith('knowledge-') ? (
                      <Link
                        href={`/incidents/${mem.incidentId}`}
                        className="font-mono text-[11px] text-sky-600 hover:underline dark:text-sky-400"
                      >
                        Incident: {mem.incidentId}
                      </Link>
                    ) : mem.incidentId ? (
                      <span className="font-mono text-[11px] text-slate-500">
                        Ref: {mem.incidentId}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-3 font-mono text-[11px] text-slate-500">
                    <span>Score: {Math.round(mem.score * 100)}%</span>
                    {mem.occurredAt ? (
                      <span>{new Date(mem.occurredAt).toLocaleString()}</span>
                    ) : null}
                  </div>
                </div>

                <p className="mt-2 whitespace-pre-line text-slate-700 dark:text-slate-200">
                  {mem.text}
                </p>
              </div>
            ))}
          </div>
        )}

        {/* Hindsight Reflect Pattern Analysis */}
        <section className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-surface-900">
          <div className="flex items-center gap-2">
            <Brain className="h-4 w-4 text-sky-600 dark:text-sky-400" />
            <h2 className="text-sm font-semibold">Cross-Incident Pattern Reflection</h2>
          </div>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Uses Hindsight Reflect to synthesize recurring patterns across retained experiences.
          </p>

          <form
            onSubmit={(e) => void handleReflect(e)}
            className="mt-3 flex flex-wrap items-center gap-2"
          >
            <input
              type="text"
              value={reflectionTopic}
              onChange={(e) => setReflectionTopic(e.target.value)}
              className="flex-1 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs dark:border-slate-700 dark:bg-surface-950"
            />
            <button
              type="submit"
              disabled={reflecting}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-slate-100 px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-200 disabled:opacity-50 dark:border-slate-700 dark:bg-surface-800 dark:text-slate-200"
            >
              {reflecting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Sparkles className="h-3.5 w-3.5" />
              )}
              Reflect Patterns
            </button>
          </form>

          {reflection ? (
            <div className="mt-3 rounded-md border border-slate-200 bg-slate-50 p-3 text-xs dark:border-slate-800 dark:bg-surface-950">
              {reflection.degraded ? (
                <p className="text-amber-700 dark:text-amber-300">
                  Reflection degraded: {reflection.degradedReason}
                </p>
              ) : (
                <p className="whitespace-pre-line text-slate-700 dark:text-slate-200">
                  {reflection.synthesis || 'No pattern synthesis returned.'}
                </p>
              )}
            </div>
          ) : null}
        </section>
      </div>
    </AppShell>
  );
}
