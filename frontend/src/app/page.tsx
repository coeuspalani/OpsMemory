'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  MessageSquare,
  RefreshCw,
  Server,
  ShieldAlert,
} from 'lucide-react';
import { Incident, IncidentSeverity, IncidentStatus } from '@opsmemory/shared';
import { AppShell } from '@/components/AppShell';
import { IncidentStatusBadge, SeverityBadge } from '@/components/ui/Badges';
import {
  DegradedBanner,
  EmptyState,
  ErrorBanner,
  LoadingState,
} from '@/components/ui/States';
import {
  LiveInfrastructureResponse,
  fetchIncidents,
  fetchLiveServiceHealth,
} from '@/lib/api-client';

export default function OverviewPage() {
  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [totalIncidents, setTotalIncidents] = useState(0);
  const [liveInfra, setLiveInfra] = useState<LiveInfrastructureResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadDashboard = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [incRes, infraRes] = await Promise.allSettled([
        fetchIncidents({ limit: 50 }),
        fetchLiveServiceHealth(),
      ]);

      if (incRes.status === 'fulfilled') {
        setIncidents(incRes.value.incidents);
        setTotalIncidents(incRes.value.total);
      } else {
        throw incRes.reason;
      }

      if (infraRes.status === 'fulfilled') {
        setLiveInfra(infraRes.value);
      } else {
        setLiveInfra(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to fetch dashboard data');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadDashboard();
  }, [loadDashboard]);

  const activeIncidents = incidents.filter(
    (inc) => inc.status !== IncidentStatus.RESOLVED,
  );
  const criticalIncidents = activeIncidents.filter(
    (inc) => inc.severity === IncidentSeverity.SEV1,
  );
  const resolvedIncidents = incidents.filter(
    (inc) => inc.status === IncidentStatus.RESOLVED,
  );

  return (
    <AppShell
      title="Overview Dashboard"
      subtitle="Live infrastructure posture, incident telemetry, and recent activity"
      actions={
        <button
          type="button"
          onClick={() => void loadDashboard()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-surface-800 dark:text-slate-200 dark:hover:bg-slate-700"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      }
    >
      <div className="space-y-6">
        {error ? (
          <ErrorBanner
            title="Failed to reach OpsMemory backend"
            message={error}
            onRetry={() => void loadDashboard()}
          />
        ) : null}

        {liveInfra?.prometheusDegraded ? (
          <DegradedBanner
            title="Prometheus Telemetry Partially Unavailable"
            message={
              liveInfra.prometheusError ??
              'Live service metrics could not be queried from Prometheus.'
            }
          />
        ) : null}

        {/* KPI Cards */}
        <section className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <div className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-surface-900">
            <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
              <span>Total Incidents</span>
              <AlertTriangle className="h-4 w-4 text-slate-400" />
            </div>
            <p className="mt-2 text-2xl font-semibold tabular-nums">
              {loading && incidents.length === 0 ? '—' : totalIncidents}
            </p>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Ingested via Grafana webhooks
            </p>
          </div>

          <div className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-surface-900">
            <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
              <span>Active Incidents</span>
              <ShieldAlert className="h-4 w-4 text-amber-500" />
            </div>
            <p className="mt-2 text-2xl font-semibold tabular-nums text-amber-600 dark:text-amber-400">
              {loading && incidents.length === 0 ? '—' : activeIncidents.length}
            </p>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Open, investigating, or awaiting feedback
            </p>
          </div>

          <div className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-surface-900">
            <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
              <span>Critical Incidents (SEV1)</span>
              <AlertTriangle className="h-4 w-4 text-rose-500" />
            </div>
            <p className="mt-2 text-2xl font-semibold tabular-nums text-rose-600 dark:text-rose-400">
              {loading && incidents.length === 0 ? '—' : criticalIncidents.length}
            </p>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Active SEV1 conditions requiring attention
            </p>
          </div>

          <div className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-surface-900">
            <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
              <span>Resolved Incidents</span>
              <CheckCircle2 className="h-4 w-4 text-emerald-500" />
            </div>
            <p className="mt-2 text-2xl font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
              {loading && incidents.length === 0 ? '—' : resolvedIncidents.length}
            </p>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Verified &amp; closed lifecycle records
            </p>
          </div>
        </section>

        {/* Service Health */}
        <section className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-surface-900">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-sm font-semibold">Microservice Health</h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Real-time Prometheus &amp; active HTTP health probes across configured services
              </p>
            </div>
            <div className="flex items-center gap-3">
              <Link
                href="/services"
                className="inline-flex items-center gap-1 rounded-md border border-sky-200 bg-sky-50 px-2.5 py-1 text-xs font-medium text-sky-700 hover:bg-sky-100 dark:border-sky-800 dark:bg-sky-500/10 dark:text-sky-300 dark:hover:bg-sky-500/20"
              >
                + Link App / Service
              </Link>
              <Link
                href="/diagnostics"
                className="inline-flex items-center gap-1 text-xs font-medium text-sky-600 hover:underline dark:text-sky-400"
              >
                Full diagnostics
                <ArrowRight className="h-3 w-3" />
              </Link>
            </div>
          </div>

          {loading && !liveInfra ? (
            <div className="mt-4">
              <LoadingState label="Probing microservice metrics..." />
            </div>
          ) : !liveInfra || liveInfra.services.length === 0 ? (
            <div className="mt-4">
              <EmptyState
                title="No live service telemetry available"
                description="Start Prometheus and the sample microservices via Docker Compose to inspect live availability, 5xx rates, latency, and DB pool usage."
              />
            </div>
          ) : (
            <div className="mt-4 grid gap-4 md:grid-cols-3">
              {liveInfra.services.map((svc) => (
                <div
                  key={svc.service}
                  className="rounded-md border border-slate-200 bg-slate-50 p-4 dark:border-slate-800 dark:bg-surface-950"
                >
                  <div className="flex items-center justify-between">
                    <div className="min-w-0">
                      <span className="flex items-center gap-2 font-mono text-xs font-semibold">
                        <Server className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                        <span className="truncate">{svc.displayName || svc.service}</span>
                      </span>
                      {svc.environment ? (
                        <span className="mt-0.5 block font-mono text-[10px] text-slate-500 dark:text-slate-400">
                          {svc.service} · {svc.environment}
                        </span>
                      ) : null}
                    </div>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                        svc.healthy === null
                          ? 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-400'
                          : svc.healthy
                            ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300'
                            : 'bg-rose-100 text-rose-800 dark:bg-rose-500/15 dark:text-rose-300'
                      }`}
                    >
                      {svc.healthy === null
                        ? 'No Data'
                        : svc.healthy
                          ? 'Healthy'
                          : 'Degraded'}
                    </span>
                  </div>
                  <dl className="mt-3 grid grid-cols-3 gap-2 text-xs">
                    <div>
                      <dt className="text-[11px] text-slate-500 dark:text-slate-400">5xx Rate</dt>
                      <dd className="font-mono font-medium">
                        {svc.errorRate5xxPercent !== null
                          ? `${svc.errorRate5xxPercent}%`
                          : '—'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[11px] text-slate-500 dark:text-slate-400">P95 Lat</dt>
                      <dd className="font-mono font-medium">
                        {svc.p95LatencySeconds !== null
                          ? `${svc.p95LatencySeconds}s`
                          : '—'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[11px] text-slate-500 dark:text-slate-400">DB Pool</dt>
                      <dd className="font-mono font-medium">
                        {svc.dbPoolUtilizationPercent !== null
                          ? `${svc.dbPoolUtilizationPercent}%`
                          : '—'}
                      </dd>
                    </div>
                  </dl>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Recent Incident Activity */}
        <section className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-surface-900">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-sm font-semibold">Recent Incident Activity</h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Latest incidents detected across monitored infrastructure
              </p>
            </div>
            <Link
              href="/incidents"
              className="inline-flex items-center gap-1 text-xs font-medium text-sky-600 hover:underline dark:text-sky-400"
            >
              Manage all incidents
              <ArrowRight className="h-3 w-3" />
            </Link>
          </div>

          <div className="mt-4">
            {loading && incidents.length === 0 ? (
              <LoadingState label="Loading recent incidents..." />
            ) : incidents.length === 0 ? (
              <EmptyState
                title="No incidents recorded"
                description="When Grafana alert rules fire, OpsMemory automatically ingests the alert and starts an AI investigation."
              />
            ) : (
              <div className="divide-y divide-slate-200 rounded-md border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
                {incidents.slice(0, 8).map((incident) => (
                  <div
                    key={incident.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 hover:bg-slate-50 dark:hover:bg-surface-800/50"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <SeverityBadge severity={incident.severity} />
                        <Link
                          href={`/incidents/${incident.id}`}
                          className="truncate text-sm font-medium text-slate-900 hover:text-sky-600 dark:text-slate-100 dark:hover:text-sky-400"
                        >
                          <span className="mr-1.5 font-mono text-xs text-slate-500 dark:text-slate-400">
                            {incident.incidentCode}
                          </span>
                          {incident.title}
                        </Link>
                      </div>
                      <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                        <span className="font-mono">{incident.serviceName}</span> &middot;{' '}
                        {incident.alertName} &middot; Detected{' '}
                        {new Date(incident.startedAt).toLocaleString()}
                      </p>
                    </div>

                    <div className="flex items-center gap-2">
                      <IncidentStatusBadge status={incident.status} />
                      <Link
                        href={`/chat?incidentId=${incident.id}`}
                        className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-surface-800 dark:text-slate-200 dark:hover:bg-slate-700"
                        title="Ask SRE Copilot about this incident"
                      >
                        <MessageSquare className="h-3 w-3" />
                        Ask AI
                      </Link>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>
      </div>
    </AppShell>
  );
}
