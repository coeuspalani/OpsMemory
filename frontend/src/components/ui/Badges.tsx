'use client';

import {
  IncidentSeverity,
  IncidentStatus,
  InvestigationStatus,
  InvestigationStepStatus,
  MemoryVerificationResult,
} from '@opsmemory/shared';

export function SeverityBadge({ severity }: { severity: IncidentSeverity | string }) {
  const styles: Record<string, string> = {
    SEV1: 'bg-rose-100 text-rose-800 border-rose-200 dark:bg-rose-500/15 dark:text-rose-300 dark:border-rose-500/30',
    SEV2: 'bg-amber-100 text-amber-800 border-amber-200 dark:bg-amber-500/15 dark:text-amber-300 dark:border-amber-500/30',
    SEV3: 'bg-sky-100 text-sky-800 border-sky-200 dark:bg-sky-500/15 dark:text-sky-300 dark:border-sky-500/30',
    SEV4: 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-700/40 dark:text-slate-300 dark:border-slate-600/40',
  };
  return (
    <span
      className={`inline-flex items-center rounded border px-2 py-0.5 font-mono text-[11px] font-semibold ${
        styles[severity] ?? styles.SEV3
      }`}
    >
      {severity}
    </span>
  );
}

export function IncidentStatusBadge({ status }: { status: IncidentStatus | string }) {
  const styles: Record<string, string> = {
    OPEN: 'bg-rose-100 text-rose-800 dark:bg-rose-500/15 dark:text-rose-300',
    INVESTIGATING: 'bg-sky-100 text-sky-800 dark:bg-sky-500/15 dark:text-sky-300',
    ANALYSIS_COMPLETED:
      'bg-indigo-100 text-indigo-800 dark:bg-indigo-500/15 dark:text-indigo-300',
    AWAITING_ENGINEER_FEEDBACK:
      'bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300',
    RESOLVED: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300',
  };
  return (
    <span
      className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
        styles[status] ?? 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
      }`}
    >
      {status.replace(/_/g, ' ')}
    </span>
  );
}

export function InvestigationStatusBadge({
  status,
}: {
  status: InvestigationStatus | InvestigationStepStatus | string;
}) {
  const styles: Record<string, string> = {
    COMPLETED: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300',
    SUCCEEDED: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300',
    RUNNING: 'bg-sky-100 text-sky-800 dark:bg-sky-500/15 dark:text-sky-300',
    IN_PROGRESS: 'bg-sky-100 text-sky-800 dark:bg-sky-500/15 dark:text-sky-300',
    AWAITING_ENGINEER_FEEDBACK:
      'bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300',
    DEGRADED: 'bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300',
    FAILED: 'bg-rose-100 text-rose-800 dark:bg-rose-500/15 dark:text-rose-300',
    PENDING: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400',
  };
  return (
    <span
      className={`inline-flex items-center rounded px-2 py-0.5 text-[11px] font-medium ${
        styles[status] ?? 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
      }`}
    >
      {status.replace(/_/g, ' ')}
    </span>
  );
}

export function VerificationBadge({
  verification,
}: {
  verification: MemoryVerificationResult | string;
}) {
  if (verification === MemoryVerificationResult.VERIFIED_SUCCESS) {
    return (
      <span className="inline-flex items-center rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-medium text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300">
        Verified Resolution
      </span>
    );
  }
  if (verification === MemoryVerificationResult.VERIFIED_UNSUCCESSFUL) {
    return (
      <span className="inline-flex items-center rounded-full bg-rose-100 px-2.5 py-0.5 text-[11px] font-medium text-rose-800 dark:bg-rose-500/15 dark:text-rose-300">
        Unsuccessful Attempt
      </span>
    );
  }
  return (
    <span className="inline-flex items-center rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-medium text-amber-800 dark:bg-amber-500/15 dark:text-amber-300">
      Unconfirmed Hypothesis
    </span>
  );
}
