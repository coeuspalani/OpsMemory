'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { ArrowRight, MessageSquare, RefreshCw } from 'lucide-react';
import {
  Incident,
  IncidentSeverity,
  IncidentStatus,
  Investigation,
} from '@opsmemory/shared';
import { AppShell } from '@/components/AppShell';
import {
  IncidentStatusBadge,
  InvestigationStatusBadge,
  SeverityBadge,
} from '@/components/ui/Badges';
import { EmptyState, ErrorBanner, LoadingState } from '@/components/ui/States';
import { fetchIncidentInvestigations, fetchIncidents } from '@/lib/api-client';

export default function IncidentsPage() {
  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [latestInvestigations, setLatestInvestigations] = useState<
    Record<string, Investigation | undefined>
  >({});
  const [statusFilter, setStatusFilter] = useState<string>('');
  const [severityFilter, setSeverityFilter] = useState<string>('');
  const [serviceFilter, setServiceFilter] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadIncidents = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const { incidents: list } = await fetchIncidents({
        status: statusFilter ? (statusFilter as IncidentStatus) : undefined,
        severity: severityFilter ? (severityFilter as IncidentSeverity) : undefined,
        serviceName: serviceFilter.trim() || undefined,
        limit: 100,
      });
      setIncidents(list);

      // Load latest investigation progress for top incidents in parallel
      const entries = await Promise.all(
        list.slice(0, 25).map(async (inc) => {
          try {
            const invs = await fetchIncidentInvestigations(inc.id);
            return [inc.id, invs[0]] as const;
          } catch {
            return [inc.id, undefined] as const;
          }
        }),
      );
      setLatestInvestigations(Object.fromEntries(entries));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load incidents');
    } finally {
      setLoading(false);
    }
  }, [statusFilter, severityFilter, serviceFilter]);

  useEffect(() => {
    void loadIncidents();
  }, [loadIncidents]);

  return (
    <AppShell
      title="Incident Management"
      subtitle="Track active infrastructure alerts, lifecycle state, and AI investigation progress"
      actions={
        <button
          type="button"
          onClick={() => void loadIncidents()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-surface-800 dark:text-slate-200 dark:hover:bg-slate-700"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      }
    >
      <div className="space-y-4">
        {error ? (
          <ErrorBanner message={error} onRetry={() => void loadIncidents()} />
        ) : null}

        {/* Filters */}
        <section className="flex flex-wrap items-center gap-3 rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-surface-900">
          <div className="flex items-center gap-2">
            <label htmlFor="status-filter" className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Status
            </label>
            <select
              id="status-filter"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-surface-950"
            >
              <option value="">All Statuses</option>
              {Object.values(IncidentStatus).map((st) => (
                <option key={st} value={st}>
                  {st.replace(/_/g, ' ')}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center gap-2">
            <label htmlFor="severity-filter" className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Severity
            </label>
            <select
              id="severity-filter"
              value={severityFilter}
              onChange={(e) => setSeverityFilter(e.target.value)}
              className="rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-surface-950"
            >
              <option value="">All Severities</option>
              {Object.values(IncidentSeverity).map((sev) => (
                <option key={sev} value={sev}>
                  {sev}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center gap-2">
            <label htmlFor="service-filter" className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Service
            </label>
            <input
              id="service-filter"
              type="text"
              value={serviceFilter}
              onChange={(e) => setServiceFilter(e.target.value)}
              placeholder="e.g. payment-service"
              className="w-44 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-surface-950"
            />
          </div>
        </section>

        {/* Table */}
        {loading && incidents.length === 0 ? (
          <LoadingState label="Fetching incident records..." />
        ) : incidents.length === 0 ? (
          <EmptyState
            title="No matching incidents found"
            description="Adjust filters or wait for Grafana alert webhooks to ingest new infrastructure incidents."
          />
        ) : (
          <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-surface-900">
            <table className="min-w-full divide-y divide-slate-200 text-left text-xs dark:divide-slate-800">
              <thead className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:bg-surface-950 dark:text-slate-400">
                <tr>
                  <th className="px-4 py-3">Incident</th>
                  <th className="px-4 py-3">Severity</th>
                  <th className="px-4 py-3">Affected Service</th>
                  <th className="px-4 py-3">Detected</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Investigation</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                {incidents.map((inc) => {
                  const inv = latestInvestigations[inc.id];
                  return (
                    <tr
                      key={inc.id}
                      className="hover:bg-slate-50 dark:hover:bg-surface-800/40"
                    >
                      <td className="px-4 py-3">
                        <Link
                          href={`/incidents/${inc.id}`}
                          className="font-medium text-slate-900 hover:text-sky-600 dark:text-slate-100 dark:hover:text-sky-400"
                        >
                          <span className="mr-1.5 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                            {inc.incidentCode}
                          </span>
                          {inc.title}
                        </Link>
                        <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                          {inc.alertName} &middot; {inc.occurrenceCount}x
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <SeverityBadge severity={inc.severity} />
                      </td>
                      <td className="px-4 py-3 font-mono">{inc.serviceName}</td>
                      <td className="px-4 py-3 whitespace-nowrap text-slate-500 dark:text-slate-400">
                        {new Date(inc.startedAt).toLocaleString()}
                      </td>
                      <td className="px-4 py-3">
                        <IncidentStatusBadge status={inc.status} />
                      </td>
                      <td className="px-4 py-3">
                        {inv ? (
                          <div className="flex flex-col gap-1">
                            <InvestigationStatusBadge status={inv.status} />
                            {inv.confidenceScore !== null ? (
                              <span className="text-[11px] text-slate-500 dark:text-slate-400">
                                Conf: {Math.round(inv.confidenceScore * 100)}%
                              </span>
                            ) : null}
                          </div>
                        ) : (
                          <span className="text-slate-400">Not started</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-2">
                          <Link
                            href={`/chat?incidentId=${inc.id}`}
                            className="inline-flex items-center gap-1 rounded border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                          >
                            <MessageSquare className="h-3 w-3" />
                            Chat
                          </Link>
                          <Link
                            href={`/incidents/${inc.id}`}
                            className="inline-flex items-center gap-1 rounded bg-sky-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-sky-700"
                          >
                            Details
                            <ArrowRight className="h-3 w-3" />
                          </Link>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </AppShell>
  );
}
