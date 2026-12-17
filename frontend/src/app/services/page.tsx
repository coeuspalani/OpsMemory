'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Check,
  CheckCircle2,
  Code2,
  Copy,
  Edit3,
  Play,
  Plug,
  Plus,
  RefreshCw,
  Server,
  Trash2,
  XCircle,
} from 'lucide-react';
import {
  DEFAULT_SERVICE_ALERT_THRESHOLDS,
  MonitoredService,
  ServiceConnectionTestResult,
  ServiceOnboardingSnippets,
  ServiceProbeMode,
} from '@opsmemory/shared';
import { AppShell } from '@/components/AppShell';
import { EmptyState, ErrorBanner, LoadingState } from '@/components/ui/States';
import { useIdentity } from '@/context/IdentityContext';
import {
  createMonitoredService,
  deleteMonitoredService,
  fetchMonitoredServiceDetail,
  fetchMonitoredServices,
  probeMonitoredServiceNow,
  simulateServiceAlert,
  syncPrometheusTargets,
  testServiceConnection,
  updateMonitoredService,
} from '@/lib/api-client';

interface FormState {
  serviceName: string;
  displayName: string;
  environment: string;
  baseUrl: string;
  healthPath: string;
  metricsPath: string;
  scrapeTarget: string;
  probeMode: ServiceProbeMode;
  lokiSelector: string;
  errorRate5xxPercent: number;
  p95LatencyMs: number;
  cpuPercent: number;
  dbPoolPercent: number;
  consecutiveFailures: number;
  checkIntervalSeconds: number;
  autoAlertEnabled: boolean;
  autoInvestigate: boolean;
  notes: string;
}

const EMPTY_FORM: FormState = {
  serviceName: '',
  displayName: '',
  environment: 'production',
  baseUrl: 'http://host.docker.internal:8080',
  healthPath: '/health',
  metricsPath: '/metrics',
  scrapeTarget: '',
  probeMode: 'AUTO',
  lokiSelector: '',
  errorRate5xxPercent: DEFAULT_SERVICE_ALERT_THRESHOLDS.errorRate5xxPercent,
  p95LatencyMs: DEFAULT_SERVICE_ALERT_THRESHOLDS.p95LatencyMs,
  cpuPercent: DEFAULT_SERVICE_ALERT_THRESHOLDS.cpuPercent,
  dbPoolPercent: DEFAULT_SERVICE_ALERT_THRESHOLDS.dbPoolPercent,
  consecutiveFailures: DEFAULT_SERVICE_ALERT_THRESHOLDS.consecutiveFailures,
  checkIntervalSeconds: DEFAULT_SERVICE_ALERT_THRESHOLDS.checkIntervalSeconds,
  autoAlertEnabled: true,
  autoInvestigate: DEFAULT_SERVICE_ALERT_THRESHOLDS.autoInvestigate,
  notes: '',
};

type SnippetTab = 'docker' | 'express' | 'python' | 'prometheus' | 'curl';

function probeStatusBadgeClass(status: MonitoredService['lastProbeStatus']): string {
  switch (status) {
    case 'HEALTHY':
      return 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300';
    case 'DEGRADED':
      return 'bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300';
    case 'UNREACHABLE':
      return 'bg-rose-100 text-rose-800 dark:bg-rose-500/15 dark:text-rose-300';
    default:
      return 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300';
  }
}

export default function ServicesPage() {
  const { identity } = useIdentity();

  const [services, setServices] = useState<MonitoredService[]>([]);
  const [targetsPath, setTargetsPath] = useState<string>('');
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [bannerInfo, setBannerInfo] = useState<{
    message: string;
    incidentId?: string;
  } | null>(null);

  const [showWizard, setShowWizard] = useState(false);
  const [editingServiceId, setEditingServiceId] = useState<string | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [testingConn, setTestingConn] = useState(false);
  const [testResult, setTestResult] = useState<ServiceConnectionTestResult | null>(null);
  const [saving, setSaving] = useState(false);

  const [busyId, setBusyId] = useState<string | null>(null);
  const [syncingProm, setSyncingProm] = useState(false);

  const [snippetService, setSnippetService] = useState<MonitoredService | null>(null);
  const [snippets, setSnippets] = useState<ServiceOnboardingSnippets | null>(null);
  const [snippetTab, setSnippetTab] = useState<SnippetTab>('docker');
  const [copiedTab, setCopiedTab] = useState(false);

  const loadServices = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchMonitoredServices(identity);
      setServices(res.services);
      setTargetsPath(res.prometheusTargetsPath);
      setLastSyncedAt(res.prometheusLastSyncedAt);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load monitored services');
    } finally {
      setLoading(false);
    }
  }, [identity]);

  useEffect(() => {
    void loadServices();
  }, [loadServices]);

  const applyPreset = (preset: 'host' | 'docker' | 'prometheus') => {
    setTestResult(null);
    if (preset === 'host') {
      setForm({
        ...EMPTY_FORM,
        serviceName: 'my-host-app',
        displayName: 'My Host App',
        environment: 'local',
        baseUrl: 'http://host.docker.internal:8080',
        probeMode: 'AUTO',
        notes: 'App running directly on laptop/host port 8080',
      });
    } else if (preset === 'docker') {
      setForm({
        ...EMPTY_FORM,
        serviceName: 'billing-api',
        displayName: 'Billing API',
        environment: 'staging',
        baseUrl: 'http://billing-api:5000',
        probeMode: 'PROMETHEUS_AND_HTTP',
        notes: 'Container running on opsmemory-net network',
      });
    } else {
      setForm({
        ...EMPTY_FORM,
        serviceName: 'node-exporter',
        displayName: 'Node / Metrics Exporter',
        environment: 'production',
        baseUrl: 'http://host.docker.internal:9100',
        healthPath: '/metrics',
        metricsPath: '/metrics',
        probeMode: 'PROMETHEUS_ONLY',
        notes: 'Prometheus-only exporter target',
      });
    }
  };

  const openNewWizard = () => {
    setEditingServiceId(null);
    setForm(EMPTY_FORM);
    setTestResult(null);
    setShowWizard(true);
  };

  const openEditWizard = (svc: MonitoredService) => {
    setEditingServiceId(svc.id);
    setTestResult(null);
    setForm({
      serviceName: svc.serviceName,
      displayName: svc.displayName,
      environment: svc.environment,
      baseUrl: svc.baseUrl,
      healthPath: svc.healthPath,
      metricsPath: svc.metricsPath,
      scrapeTarget: svc.scrapeTarget,
      probeMode: svc.probeMode,
      lokiSelector: svc.lokiSelector,
      errorRate5xxPercent: svc.thresholds.errorRate5xxPercent,
      p95LatencyMs: svc.thresholds.p95LatencyMs,
      cpuPercent: svc.thresholds.cpuPercent,
      dbPoolPercent: svc.thresholds.dbPoolPercent,
      consecutiveFailures: svc.thresholds.consecutiveFailures,
      checkIntervalSeconds: svc.thresholds.checkIntervalSeconds,
      autoAlertEnabled: svc.autoAlertEnabled,
      autoInvestigate: svc.thresholds.autoInvestigate,
      notes: svc.notes ?? '',
    });
    setShowWizard(true);
  };

  const handleTestConnection = async () => {
    setTestingConn(true);
    setError(null);
    try {
      const result = await testServiceConnection(
        {
          ...(form.serviceName.trim() ? { serviceName: form.serviceName.trim() } : {}),
          baseUrl: form.baseUrl.trim(),
          healthPath: form.healthPath.trim() || '/health',
          metricsPath: form.metricsPath.trim() || '/metrics',
        },
        identity,
      );
      setTestResult(result);
      // Apply recommended probe mode & resolved Docker URL automatically for convenience
      setForm((prev) => ({
        ...prev,
        baseUrl: result.resolvedBaseUrl,
        scrapeTarget: prev.scrapeTarget.trim() || result.suggestedScrapeTarget,
        probeMode:
          prev.probeMode === 'AUTO' ? result.recommendedProbeMode : prev.probeMode,
      }));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Connection test failed');
    } finally {
      setTestingConn(false);
    }
  };

  const handleSaveService = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setBannerInfo(null);

    const thresholds = {
      errorRate5xxPercent: Number(form.errorRate5xxPercent),
      p95LatencyMs: Number(form.p95LatencyMs),
      cpuPercent: Number(form.cpuPercent),
      dbPoolPercent: Number(form.dbPoolPercent),
      consecutiveFailures: Number(form.consecutiveFailures),
      checkIntervalSeconds: Number(form.checkIntervalSeconds),
      autoInvestigate: form.autoInvestigate,
    };

    try {
      if (editingServiceId) {
        const res = await updateMonitoredService(
          editingServiceId,
          {
            displayName: form.displayName.trim() || form.serviceName.trim(),
            environment: form.environment.trim() || 'production',
            baseUrl: form.baseUrl.trim(),
            healthPath: form.healthPath.trim() || '/health',
            metricsPath: form.metricsPath.trim() || '/metrics',
            ...(form.scrapeTarget.trim() ? { scrapeTarget: form.scrapeTarget.trim() } : {}),
            probeMode: form.probeMode,
            ...(form.lokiSelector.trim() ? { lokiSelector: form.lokiSelector.trim() } : {}),
            thresholds,
            autoAlertEnabled: form.autoAlertEnabled,
            notes: form.notes.trim() || null,
          },
          identity,
        );
        setBannerInfo({
          message: `Updated "${res.service.serviceName}" and synced Prometheus targets (${res.prometheusSync.targetCount} dynamic target(s)).`,
        });
      } else {
        const res = await createMonitoredService(
          {
            serviceName: form.serviceName.trim().toLowerCase(),
            ...(form.displayName.trim() ? { displayName: form.displayName.trim() } : {}),
            environment: form.environment.trim() || 'production',
            baseUrl: form.baseUrl.trim(),
            healthPath: form.healthPath.trim() || '/health',
            metricsPath: form.metricsPath.trim() || '/metrics',
            ...(form.scrapeTarget.trim() ? { scrapeTarget: form.scrapeTarget.trim() } : {}),
            probeMode: form.probeMode,
            ...(form.lokiSelector.trim() ? { lokiSelector: form.lokiSelector.trim() } : {}),
            thresholds,
            enabled: true,
            autoAlertEnabled: form.autoAlertEnabled,
            ...(form.notes.trim() ? { notes: form.notes.trim() } : {}),
          },
          identity,
        );
        setBannerInfo({
          message: `Linked "${res.service.serviceName}"! Active probing & Prometheus discovery are now live.`,
        });
        setSnippetService(res.service);
        setSnippets(res.snippets);
      }

      setShowWizard(false);
      setEditingServiceId(null);
      await loadServices();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save service configuration');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (svc: MonitoredService) => {
    setBusyId(svc.id);
    setError(null);
    try {
      await updateMonitoredService(svc.id, { enabled: !svc.enabled }, identity);
      await loadServices();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed updating service toggle');
    } finally {
      setBusyId(null);
    }
  };

  const handleProbeNow = async (svc: MonitoredService) => {
    setBusyId(svc.id);
    setError(null);
    setBannerInfo(null);
    try {
      const outcome = await probeMonitoredServiceNow(svc.id, identity);
      setBannerInfo({
        message: `Probed "${svc.serviceName}": ${outcome.probeStatus} (${outcome.latencyMs ?? 0}ms${
          outcome.httpStatus ? `, HTTP ${outcome.httpStatus}` : ''
        })${outcome.alertAction !== 'none' ? ` — synthetic alert ${outcome.alertAction}` : ''}.`,
      });
      await loadServices();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Live probe failed');
    } finally {
      setBusyId(null);
    }
  };

  const handleSimulateAlert = async (svc: MonitoredService) => {
    setBusyId(svc.id);
    setError(null);
    setBannerInfo(null);
    try {
      const res = await simulateServiceAlert(svc.id, identity, {
        alertName: 'ServiceVerificationAlert',
        severity: 'SEV1',
      });
      const incidentId = res.incidents[0]?.id;
      setBannerInfo({
        message: `Triggered verification alert for "${svc.serviceName}" (${res.createdCount} created, ${res.duplicateCount} deduplicated).`,
        incidentId,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to simulate alert');
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (svc: MonitoredService) => {
    setBusyId(svc.id);
    setError(null);
    try {
      await deleteMonitoredService(svc.id, identity);
      if (snippetService?.id === svc.id) {
        setSnippetService(null);
        setSnippets(null);
      }
      setBannerInfo({ message: `Removed "${svc.serviceName}" from monitored services.` });
      await loadServices();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed deleting service');
    } finally {
      setBusyId(null);
    }
  };

  const handleOpenSnippets = async (svc: MonitoredService) => {
    setBusyId(svc.id);
    setError(null);
    try {
      const detail = await fetchMonitoredServiceDetail(svc.id, identity);
      setSnippetService(detail.service);
      setSnippets(detail.snippets);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed loading integration snippets');
    } finally {
      setBusyId(null);
    }
  };

  const handleSyncPrometheus = async () => {
    setSyncingProm(true);
    setError(null);
    try {
      const sync = await syncPrometheusTargets(identity);
      setLastSyncedAt(sync.syncedAt);
      setTargetsPath(sync.targetsFilePath);
      setBannerInfo({
        message: `Synced ${sync.targetCount} custom target(s) to Prometheus (${
          sync.reloaded ? 'Prometheus reloaded immediately' : 'Prometheus auto-reloads every 5s'
        }).`,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed syncing Prometheus targets');
    } finally {
      setSyncingProm(false);
    }
  };

  const activeSnippetCode = snippets
    ? snippetTab === 'docker'
      ? snippets.dockerComposeLabelsYaml
      : snippetTab === 'express'
        ? snippets.expressInstrumentationTs
        : snippetTab === 'python'
          ? snippets.pythonFastApiInstrumentationPy
          : snippetTab === 'prometheus'
            ? snippets.prometheusFileSdJson
            : snippets.curlTestWebhookCommand
    : '';

  const copyActiveSnippet = async () => {
    if (!activeSnippetCode) return;
    try {
      await navigator.clipboard.writeText(activeSnippetCode);
      setCopiedTab(true);
      setTimeout(() => setCopiedTab(false), 1800);
    } catch {
      // Clipboard API may be unavailable in restricted contexts
    }
  };

  return (
    <AppShell
      title="Monitored Services & App Onboarding"
      subtitle="Link any external app, Docker container, or API endpoint with live connection testing, dynamic Prometheus discovery, and active HTTP alerting"
      actions={
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void handleSyncPrometheus()}
            disabled={syncingProm}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-surface-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${syncingProm ? 'animate-spin' : ''}`} />
            Sync Prometheus
          </button>
          <button
            type="button"
            onClick={openNewWizard}
            className="inline-flex items-center gap-1.5 rounded-md bg-sky-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-sky-700"
          >
            <Plus className="h-3.5 w-3.5" />
            Link New App / Service
          </button>
        </div>
      }
    >
      <div className="space-y-6">
        {error ? <ErrorBanner message={error} onRetry={() => void loadServices()} /> : null}

        {bannerInfo ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-xs text-emerald-900 dark:border-emerald-800/60 dark:bg-emerald-950/40 dark:text-emerald-200">
            <span className="flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
              {bannerInfo.message}
            </span>
            {bannerInfo.incidentId ? (
              <Link
                href={`/incidents/${bannerInfo.incidentId}`}
                className="font-semibold underline hover:no-underline"
              >
                Inspect Investigation →
              </Link>
            ) : null}
          </div>
        ) : null}

        {/* Onboarding / Edit Wizard */}
        {showWizard ? (
          <section className="rounded-lg border border-sky-200 bg-white p-5 shadow-sm dark:border-sky-900/50 dark:bg-surface-900">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-3 dark:border-slate-800">
              <div>
                <h2 className="flex items-center gap-2 text-sm font-semibold">
                  <Plug className="h-4 w-4 text-sky-600 dark:text-sky-400" />
                  {editingServiceId
                    ? `Configure Service: ${form.serviceName}`
                    : 'Link New App or Microservice'}
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Works with Prometheus + Health apps or plain HTTP /health APIs without metrics.
                </p>
              </div>
              {!editingServiceId ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] text-slate-500">Quick fill:</span>
                  <button
                    type="button"
                    onClick={() => applyPreset('host')}
                    className="rounded border border-slate-200 px-2 py-1 text-[11px] font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-surface-800"
                  >
                    Host App (:8080)
                  </button>
                  <button
                    type="button"
                    onClick={() => applyPreset('docker')}
                    className="rounded border border-slate-200 px-2 py-1 text-[11px] font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-surface-800"
                  >
                    Docker Container
                  </button>
                  <button
                    type="button"
                    onClick={() => applyPreset('prometheus')}
                    className="rounded border border-slate-200 px-2 py-1 text-[11px] font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-surface-800"
                  >
                    Prometheus Exporter
                  </button>
                </div>
              ) : null}
            </div>

            <form onSubmit={handleSaveService} className="mt-4 space-y-5">
              <div className="grid gap-3 md:grid-cols-3">
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
                    Service Slug *
                  </label>
                  <input
                    type="text"
                    required
                    disabled={Boolean(editingServiceId)}
                    value={form.serviceName}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        serviceName: e.target.value.toLowerCase(),
                      }))
                    }
                    placeholder="e.g. billing-api"
                    className="mt-1 w-full rounded-md border border-slate-200 bg-white px-3 py-1.5 font-mono text-xs disabled:opacity-60 dark:border-slate-700 dark:bg-surface-950"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
                    Display Name
                  </label>
                  <input
                    type="text"
                    value={form.displayName}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, displayName: e.target.value }))
                    }
                    placeholder="e.g. Billing API"
                    className="mt-1 w-full rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs dark:border-slate-700 dark:bg-surface-950"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
                    Environment
                  </label>
                  <input
                    type="text"
                    value={form.environment}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, environment: e.target.value }))
                    }
                    placeholder="production / staging / local"
                    className="mt-1 w-full rounded-md border border-slate-200 bg-white px-3 py-1.5 font-mono text-xs dark:border-slate-700 dark:bg-surface-950"
                  />
                </div>
              </div>

              <div className="grid gap-3 md:grid-cols-4">
                <div className="md:col-span-2">
                  <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
                    Base URL *
                  </label>
                  <input
                    type="url"
                    required
                    value={form.baseUrl}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, baseUrl: e.target.value }))
                    }
                    placeholder="http://host.docker.internal:8080"
                    className="mt-1 w-full rounded-md border border-slate-200 bg-white px-3 py-1.5 font-mono text-xs dark:border-slate-700 dark:bg-surface-950"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
                    Health Path
                  </label>
                  <input
                    type="text"
                    value={form.healthPath}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, healthPath: e.target.value }))
                    }
                    placeholder="/health"
                    className="mt-1 w-full rounded-md border border-slate-200 bg-white px-3 py-1.5 font-mono text-xs dark:border-slate-700 dark:bg-surface-950"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
                    Metrics Path
                  </label>
                  <input
                    type="text"
                    value={form.metricsPath}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, metricsPath: e.target.value }))
                    }
                    placeholder="/metrics"
                    className="mt-1 w-full rounded-md border border-slate-200 bg-white px-3 py-1.5 font-mono text-xs dark:border-slate-700 dark:bg-surface-950"
                  />
                </div>
              </div>

              {/* Connection Test Box */}
              <div className="rounded-md border border-slate-200 bg-slate-50 p-3.5 dark:border-slate-800 dark:bg-surface-950">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="text-xs font-medium">
                      Live Connection &amp; Capability Check
                    </p>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      Tests reachability from OpsMemory backend and auto-detects Prometheus metrics.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleTestConnection()}
                    disabled={testingConn || !form.baseUrl.trim()}
                    className="inline-flex items-center gap-1.5 rounded-md border border-sky-600 bg-white px-3 py-1.5 text-xs font-medium text-sky-700 hover:bg-sky-50 disabled:opacity-50 dark:bg-surface-900 dark:text-sky-300 dark:hover:bg-sky-950/40"
                  >
                    <Activity className={`h-3.5 w-3.5 ${testingConn ? 'animate-pulse' : ''}`} />
                    {testingConn ? 'Testing...' : 'Test Connection'}
                  </button>
                </div>

                {testResult ? (
                  <div className="mt-3 space-y-2 border-t border-slate-200 pt-3 text-xs dark:border-slate-800">
                    <div className="grid gap-2 sm:grid-cols-2">
                      <div className="flex items-start gap-2">
                        {testResult.reachableHealth ? (
                          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-500" />
                        ) : (
                          <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-500" />
                        )}
                        <div>
                          <p className="font-medium">
                            Health Endpoint:{' '}
                            {testResult.reachableHealth
                              ? `Reachable (HTTP ${testResult.healthStatusCode}, ${testResult.healthLatencyMs}ms)`
                              : `Unreachable (${testResult.healthError ?? 'no response'})`}
                          </p>
                          <p className="font-mono text-[11px] text-slate-500">
                            {testResult.healthUrl}
                          </p>
                        </div>
                      </div>

                      <div className="flex items-start gap-2">
                        {testResult.reachableMetrics ? (
                          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-500" />
                        ) : (
                          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
                        )}
                        <div>
                          <p className="font-medium">
                            Prometheus Metrics:{' '}
                            {testResult.reachableMetrics
                              ? `${testResult.detectedMetricFamilies.length} metric families detected`
                              : 'Not exposed (HTTP probing will still monitor health)'}
                          </p>
                          <p className="font-mono text-[11px] text-slate-500">
                            Recommended mode: {testResult.recommendedProbeMode}
                          </p>
                        </div>
                      </div>
                    </div>

                    {testResult.networkingHints.map((hint, idx) => (
                      <p
                        key={idx}
                        className="rounded bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-900 dark:bg-amber-950/40 dark:text-amber-200"
                      >
                        {hint}
                      </p>
                    ))}
                  </div>
                ) : null}
              </div>

              {/* Monitoring Mode & Log Selector */}
              <div className="grid gap-3 md:grid-cols-3">
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
                    Probe Mode
                  </label>
                  <select
                    value={form.probeMode}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        probeMode: e.target.value as ServiceProbeMode,
                      }))
                    }
                    className="mt-1 w-full rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs dark:border-slate-700 dark:bg-surface-950"
                  >
                    <option value="AUTO">AUTO (Prometheus + HTTP Health)</option>
                    <option value="PROMETHEUS_AND_HTTP">PROMETHEUS_AND_HTTP</option>
                    <option value="HTTP_HEALTH_ONLY">HTTP_HEALTH_ONLY (No /metrics needed)</option>
                    <option value="PROMETHEUS_ONLY">PROMETHEUS_ONLY</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
                    Prometheus Scrape Target (optional)
                  </label>
                  <input
                    type="text"
                    value={form.scrapeTarget}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, scrapeTarget: e.target.value }))
                    }
                    placeholder="host.docker.internal:8080"
                    className="mt-1 w-full rounded-md border border-slate-200 bg-white px-3 py-1.5 font-mono text-xs dark:border-slate-700 dark:bg-surface-950"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
                    Loki Log Selector (optional)
                  </label>
                  <input
                    type="text"
                    value={form.lokiSelector}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, lokiSelector: e.target.value }))
                    }
                    placeholder='{service="billing-api"}'
                    className="mt-1 w-full rounded-md border border-slate-200 bg-white px-3 py-1.5 font-mono text-xs dark:border-slate-700 dark:bg-surface-950"
                  />
                </div>
              </div>

              {/* Alert Thresholds */}
              <div>
                <p className="mb-2 text-xs font-medium text-slate-700 dark:text-slate-300">
                  Alert &amp; Anomaly Thresholds
                </p>
                <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
                  <div>
                    <label className="block text-[11px] text-slate-500">5xx Rate (%)</label>
                    <input
                      type="number"
                      step="0.1"
                      min="0.1"
                      max="100"
                      value={form.errorRate5xxPercent}
                      onChange={(e) =>
                        setForm((p) => ({ ...p, errorRate5xxPercent: Number(e.target.value) }))
                      }
                      className="mt-1 w-full rounded border border-slate-200 bg-white px-2.5 py-1 font-mono text-xs dark:border-slate-700 dark:bg-surface-950"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-500">P95 Latency (ms)</label>
                    <input
                      type="number"
                      min="50"
                      max="120000"
                      value={form.p95LatencyMs}
                      onChange={(e) =>
                        setForm((p) => ({ ...p, p95LatencyMs: Number(e.target.value) }))
                      }
                      className="mt-1 w-full rounded border border-slate-200 bg-white px-2.5 py-1 font-mono text-xs dark:border-slate-700 dark:bg-surface-950"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-500">CPU (%)</label>
                    <input
                      type="number"
                      min="1"
                      max="100"
                      value={form.cpuPercent}
                      onChange={(e) =>
                        setForm((p) => ({ ...p, cpuPercent: Number(e.target.value) }))
                      }
                      className="mt-1 w-full rounded border border-slate-200 bg-white px-2.5 py-1 font-mono text-xs dark:border-slate-700 dark:bg-surface-950"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-500">DB Pool (%)</label>
                    <input
                      type="number"
                      min="1"
                      max="100"
                      value={form.dbPoolPercent}
                      onChange={(e) =>
                        setForm((p) => ({ ...p, dbPoolPercent: Number(e.target.value) }))
                      }
                      className="mt-1 w-full rounded border border-slate-200 bg-white px-2.5 py-1 font-mono text-xs dark:border-slate-700 dark:bg-surface-950"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-500">Fail Streak</label>
                    <input
                      type="number"
                      min="1"
                      max="20"
                      value={form.consecutiveFailures}
                      onChange={(e) =>
                        setForm((p) => ({ ...p, consecutiveFailures: Number(e.target.value) }))
                      }
                      className="mt-1 w-full rounded border border-slate-200 bg-white px-2.5 py-1 font-mono text-xs dark:border-slate-700 dark:bg-surface-950"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-500">Probe Interval (s)</label>
                    <input
                      type="number"
                      min="10"
                      max="3600"
                      value={form.checkIntervalSeconds}
                      onChange={(e) =>
                        setForm((p) => ({ ...p, checkIntervalSeconds: Number(e.target.value) }))
                      }
                      className="mt-1 w-full rounded border border-slate-200 bg-white px-2.5 py-1 font-mono text-xs dark:border-slate-700 dark:bg-surface-950"
                    />
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-6">
                <label className="flex items-center gap-2 text-xs">
                  <input
                    type="checkbox"
                    checked={form.autoAlertEnabled}
                    onChange={(e) =>
                      setForm((p) => ({ ...p, autoAlertEnabled: e.target.checked }))
                    }
                    className="rounded border-slate-300"
                  />
                  Auto-fire incident alert if active HTTP health probe breaches Fail Streak
                </label>
                <label className="flex items-center gap-2 text-xs">
                  <input
                    type="checkbox"
                    checked={form.autoInvestigate}
                    onChange={(e) =>
                      setForm((p) => ({ ...p, autoInvestigate: e.target.checked }))
                    }
                    className="rounded border-slate-300"
                  />
                  Auto-trigger AI Root Cause Investigation
                </label>
              </div>

              <div className="flex items-center justify-end gap-2 border-t border-slate-200 pt-3 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => {
                    setShowWizard(false);
                    setEditingServiceId(null);
                  }}
                  className="rounded-md border border-slate-200 px-3.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-surface-800"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="rounded-md bg-sky-600 px-4 py-1.5 text-xs font-medium text-white hover:bg-sky-700 disabled:opacity-50"
                >
                  {saving
                    ? 'Saving & Syncing...'
                    : editingServiceId
                      ? 'Save Changes'
                      : 'Save & Start Monitoring'}
                </button>
              </div>
            </form>
          </section>
        ) : null}

        {/* Configured Services Table/List */}
        <section className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-surface-900">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3 dark:border-slate-800">
            <div>
              <h2 className="text-sm font-semibold">
                Configured Services ({services.length})
              </h2>
              <p className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                Tenant: {identity.tenantId} · Prometheus targets file:{' '}
                {targetsPath || 'dynamic-services.json'}
                {lastSyncedAt
                  ? ` · Synced ${new Date(lastSyncedAt).toLocaleTimeString()}`
                  : ''}
              </p>
            </div>
          </div>

          {loading ? (
            <div className="mt-4">
              <LoadingState label="Loading configured services..." />
            </div>
          ) : services.length === 0 ? (
            <div className="mt-4">
              <EmptyState
                title="No services registered for this tenant"
                description="Click 'Link New App / Service' to connect any microservice, REST API, or host application."
              />
            </div>
          ) : (
            <div className="mt-4 space-y-3">
              {services.map((svc) => (
                <div
                  key={svc.id}
                  className={`rounded-lg border p-4 transition ${
                    svc.enabled
                      ? 'border-slate-200 bg-slate-50/70 dark:border-slate-800 dark:bg-surface-950'
                      : 'border-slate-200/60 bg-slate-100/50 opacity-70 dark:border-slate-800/60 dark:bg-surface-950/40'
                  }`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Server className="h-4 w-4 text-slate-400" />
                        <span className="text-sm font-semibold">{svc.displayName}</span>
                        <span className="rounded bg-slate-200/80 px-1.5 py-0.5 font-mono text-[11px] dark:bg-slate-800">
                          {svc.serviceName}
                        </span>
                        <span
                          className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${probeStatusBadgeClass(
                            svc.lastProbeStatus,
                          )}`}
                        >
                          {svc.lastProbeStatus}
                        </span>
                        <span className="rounded border border-slate-200 px-1.5 py-0.5 font-mono text-[10px] text-slate-500 dark:border-slate-700">
                          {svc.environment}
                        </span>
                        <span className="rounded border border-slate-200 px-1.5 py-0.5 font-mono text-[10px] text-slate-500 dark:border-slate-700">
                          {svc.probeMode}
                        </span>
                        {svc.isBuiltIn ? (
                          <span className="rounded bg-sky-100 px-1.5 py-0.5 text-[10px] font-medium text-sky-800 dark:bg-sky-500/15 dark:text-sky-300">
                            Built-in
                          </span>
                        ) : null}
                      </div>

                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                        <span>URL: {svc.baseUrl}</span>
                        <span>Health: {svc.healthPath}</span>
                        <span>Metrics: {svc.metricsPath}</span>
                        <span>
                          Latency:{' '}
                          {svc.lastLatencyMs !== null ? `${svc.lastLatencyMs}ms` : '—'}
                        </span>
                        <span>
                          Checked:{' '}
                          {svc.lastCheckedAt
                            ? new Date(svc.lastCheckedAt).toLocaleTimeString()
                            : 'Pending'}
                        </span>
                      </div>

                      {svc.lastError ? (
                        <p className="text-xs text-rose-600 dark:text-rose-400">
                          Last error: {svc.lastError} (failures: {svc.consecutiveFailures}/
                          {svc.thresholds.consecutiveFailures})
                        </p>
                      ) : null}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        disabled={busyId === svc.id}
                        onClick={() => void handleProbeNow(svc)}
                        className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-surface-900 dark:hover:bg-surface-800"
                      >
                        <Play className="h-3 w-3" />
                        Probe Now
                      </button>
                      <button
                        type="button"
                        disabled={busyId === svc.id}
                        onClick={() => void handleSimulateAlert(svc)}
                        className="inline-flex items-center gap-1 rounded border border-amber-300 bg-amber-50 px-2.5 py-1 text-xs font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200"
                      >
                        <AlertTriangle className="h-3 w-3" />
                        Test Alert
                      </button>
                      <button
                        type="button"
                        disabled={busyId === svc.id}
                        onClick={() => void handleOpenSnippets(svc)}
                        className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-surface-900 dark:hover:bg-surface-800"
                      >
                        <Code2 className="h-3 w-3" />
                        Snippets
                      </button>
                      <button
                        type="button"
                        disabled={busyId === svc.id}
                        onClick={() => openEditWizard(svc)}
                        className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-surface-900 dark:hover:bg-surface-800"
                      >
                        <Edit3 className="h-3 w-3" />
                        Edit
                      </button>
                      <button
                        type="button"
                        disabled={busyId === svc.id}
                        onClick={() => void handleToggleEnabled(svc)}
                        className="rounded border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-surface-900 dark:hover:bg-surface-800"
                      >
                        {svc.enabled ? 'Disable' : 'Enable'}
                      </button>
                      {!svc.isBuiltIn ? (
                        <button
                          type="button"
                          disabled={busyId === svc.id}
                          onClick={() => void handleDelete(svc)}
                          aria-label={`Delete ${svc.serviceName}`}
                          className="rounded border border-rose-200 bg-rose-50 px-2 py-1 text-xs font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      ) : null}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Integration Snippets Drawer/Panel */}
        {snippetService && snippets ? (
          <section className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-surface-900">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3 dark:border-slate-800">
              <div>
                <h2 className="text-sm font-semibold">
                  Integration Snippets for <span className="font-mono">{snippetService.serviceName}</span>
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Optional copy-paste snippets to stream Docker logs into Loki or expose Prometheus metrics from your app.
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setSnippetService(null);
                  setSnippets(null);
                }}
                className="text-xs text-slate-500 hover:underline"
              >
                Close
              </button>
            </div>

            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap gap-1.5">
                {(
                  [
                    ['docker', 'Docker Logs (Loki)'],
                    ['express', 'Node / Express'],
                    ['python', 'Python / FastAPI'],
                    ['prometheus', 'Prometheus Target JSON'],
                    ['curl', 'Webhook Test Curl'],
                  ] as Array<[SnippetTab, string]>
                ).map(([tabId, label]) => (
                  <button
                    key={tabId}
                    type="button"
                    onClick={() => setSnippetTab(tabId)}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                      snippetTab === tabId
                        ? 'bg-sky-600 text-white'
                        : 'border border-slate-200 text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-surface-800'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() => void copyActiveSnippet()}
                className="inline-flex items-center gap-1 rounded border border-slate-200 px-2.5 py-1 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-surface-800"
              >
                {copiedTab ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                {copiedTab ? 'Copied' : 'Copy'}
              </button>
            </div>

            <pre className="mt-3 overflow-x-auto rounded-md border border-slate-200 bg-slate-950 p-3.5 font-mono text-xs text-slate-100 dark:border-slate-800">
              {activeSnippetCode}
            </pre>
          </section>
        ) : null}
      </div>
    </AppShell>
  );
}
