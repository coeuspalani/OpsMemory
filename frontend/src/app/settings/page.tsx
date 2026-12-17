'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { Check, MessageSquare, RotateCcw } from 'lucide-react';
import { Conversation } from '@opsmemory/shared';
import { AppShell } from '@/components/AppShell';
import { ErrorBanner } from '@/components/ui/States';
import { useIdentity } from '@/context/IdentityContext';
import { useTheme } from '@/context/ThemeContext';
import {
  SystemDiagnosticsResponse,
  fetchConversations,
  fetchSystemDiagnostics,
} from '@/lib/api-client';
import { frontendEnv } from '@/lib/env';

export default function SettingsPage() {
  const { identity, updateIdentity, resetIdentity } = useIdentity();
  const { theme, setTheme } = useTheme();

  const [tenantId, setTenantId] = useState(identity.tenantId);
  const [userId, setUserId] = useState(identity.userId);
  const [displayName, setDisplayName] = useState(identity.displayName);
  const [role, setRole] = useState(identity.role);
  const [saved, setSaved] = useState(false);

  const [diag, setDiag] = useState<SystemDiagnosticsResponse | null>(null);
  const [sessions, setSessions] = useState<Conversation[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setTenantId(identity.tenantId);
    setUserId(identity.userId);
    setDisplayName(identity.displayName);
    setRole(identity.role);
  }, [identity]);

  const loadSettingsData = useCallback(async () => {
    setError(null);
    try {
      const [sysRes, sessRes] = await Promise.allSettled([
        fetchSystemDiagnostics(),
        fetchConversations({ tenantId: identity.tenantId, userId: identity.userId }),
      ]);
      if (sysRes.status === 'fulfilled') setDiag(sysRes.value);
      if (sessRes.status === 'fulfilled') setSessions(sessRes.value);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load configuration status');
    }
  }, [identity.tenantId, identity.userId]);

  useEffect(() => {
    void loadSettingsData();
  }, [loadSettingsData]);

  const handleSaveProfile = (e: React.FormEvent) => {
    e.preventDefault();
    updateIdentity({ tenantId, userId, displayName, role });
    setSaved(true);
    setTimeout(() => setSaved(false), 2500);
  };

  return (
    <AppShell
      title="Settings"
      subtitle="User profile, team isolation context, backend configuration status, and session management"
    >
      <div className="space-y-6">
        {error ? <ErrorBanner message={error} /> : null}

        <div className="grid gap-6 lg:grid-cols-2">
          {/* User Profile & Team Context */}
          <form
            onSubmit={handleSaveProfile}
            className="space-y-4 rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-surface-900"
          >
            <div>
              <h2 className="text-sm font-semibold">User Profile &amp; Team Context</h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Sent via <code className="font-mono">X-Tenant-Id</code> and{' '}
                <code className="font-mono">X-User-Id</code> to isolate conversations, feedback, and Hindsight memory banks.
              </p>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
                  Team / Tenant ID
                </label>
                <input
                  type="text"
                  value={tenantId}
                  onChange={(e) => setTenantId(e.target.value)}
                  className="mt-1 w-full rounded-md border border-slate-200 bg-white px-3 py-1.5 font-mono text-xs dark:border-slate-700 dark:bg-surface-950"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
                  User ID
                </label>
                <input
                  type="text"
                  value={userId}
                  onChange={(e) => setUserId(e.target.value)}
                  className="mt-1 w-full rounded-md border border-slate-200 bg-white px-3 py-1.5 font-mono text-xs dark:border-slate-700 dark:bg-surface-950"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
                  Display Name
                </label>
                <input
                  type="text"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  className="mt-1 w-full rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs dark:border-slate-700 dark:bg-surface-950"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
                  Role
                </label>
                <input
                  type="text"
                  value={role}
                  onChange={(e) => setRole(e.target.value)}
                  className="mt-1 w-full rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs dark:border-slate-700 dark:bg-surface-950"
                />
              </div>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="submit"
                className="inline-flex items-center gap-1.5 rounded-md bg-sky-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-sky-700"
              >
                {saved ? <Check className="h-3.5 w-3.5" /> : null}
                {saved ? 'Saved' : 'Save Context'}
              </button>
              <button
                type="button"
                onClick={resetIdentity}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-surface-800"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Reset Default
              </button>
            </div>
          </form>

          {/* Appearance & Configuration Status */}
          <div className="space-y-4 rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-surface-900">
            <div>
              <h2 className="text-sm font-semibold">Theme &amp; Configuration Status</h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                API Endpoint: <code className="font-mono">{frontendEnv.NEXT_PUBLIC_API_BASE_URL}</code>
              </p>
            </div>

            <div className="flex items-center gap-2">
              <span className="text-xs font-medium">Theme:</span>
              <button
                type="button"
                onClick={() => setTheme('dark')}
                className={`rounded-md border px-3 py-1 text-xs font-medium ${
                  theme === 'dark'
                    ? 'border-sky-600 bg-sky-50 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300'
                    : 'border-slate-200 dark:border-slate-700'
                }`}
              >
                Dark
              </button>
              <button
                type="button"
                onClick={() => setTheme('light')}
                className={`rounded-md border px-3 py-1 text-xs font-medium ${
                  theme === 'light'
                    ? 'border-sky-600 bg-sky-50 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300'
                    : 'border-slate-200 dark:border-slate-700'
                }`}
              >
                Light
              </button>
            </div>

            {diag ? (
              <dl className="grid grid-cols-2 gap-2 border-t border-slate-200 pt-3 text-xs dark:border-slate-800">
                <div>
                  <dt className="text-slate-500">Groq API Key</dt>
                  <dd className="font-mono">
                    {diag.configuration.hasGroqApiKey ? 'Configured' : 'Missing'}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-500">Groq Model</dt>
                  <dd className="font-mono">{diag.configuration.groqModel}</dd>
                </div>
                <div>
                  <dt className="text-slate-500">Hindsight URL</dt>
                  <dd className="font-mono">
                    {diag.configuration.hasHindsightApiUrl ? 'Configured' : 'Missing'}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-500">Prometheus / Loki</dt>
                  <dd className="font-mono">
                    {diag.configuration.hasPrometheusUrl ? 'Prom OK' : 'Prom Missing'} /{' '}
                    {diag.configuration.hasLokiUrl ? 'Loki OK' : 'Loki Missing'}
                  </dd>
                </div>
              </dl>
            ) : (
              <p className="text-xs text-slate-500">
                Backend configuration status unavailable (backend offline).
              </p>
            )}
          </div>
        </div>

        <section className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-sky-200 bg-sky-50/70 p-4 dark:border-sky-900/50 dark:bg-sky-950/30">
          <div>
            <h2 className="text-sm font-semibold text-sky-950 dark:text-sky-100">
              Link External Apps &amp; Custom Thresholds
            </h2>
            <p className="text-xs text-sky-800 dark:text-sky-300">
              Register any REST API, Docker service, or host app for automatic health probing, Prometheus scraping, and AI incident alerts.
            </p>
          </div>
          <Link
            href="/services"
            className="rounded-md bg-sky-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-sky-700"
          >
            Open Services &amp; Apps
          </Link>
        </section>

        {/* Session Management */}
        <section className="rounded-lg border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-surface-900">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-sm font-semibold">
                Active Copilot Sessions ({sessions.length})
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Persisted PostgreSQL sessions owned by {identity.userId} in tenant {identity.tenantId}
              </p>
            </div>
            <Link
              href="/chat"
              className="inline-flex items-center gap-1.5 rounded-md bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-700"
            >
              <MessageSquare className="h-3.5 w-3.5" />
              Open Copilot
            </Link>
          </div>

          {sessions.length === 0 ? (
            <p className="mt-3 text-xs text-slate-500">
              No saved sessions for this user and team context.
            </p>
          ) : (
            <div className="mt-3 divide-y divide-slate-200 rounded border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
              {sessions.map((s) => (
                <div
                  key={s.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-xs"
                >
                  <div>
                    <p className="font-medium">{s.title}</p>
                    <p className="font-mono text-[10px] text-slate-500">
                      ID: {s.id} &middot; Updated {new Date(s.updatedAt).toLocaleString()}
                    </p>
                  </div>
                  <Link
                    href={s.incidentId ? `/chat?incidentId=${s.incidentId}` : '/chat'}
                    className="rounded border border-slate-200 px-2.5 py-1 text-[11px] font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-surface-800"
                  >
                    Resume
                  </Link>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </AppShell>
  );
}
