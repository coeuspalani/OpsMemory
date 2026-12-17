'use client';

import { useState } from 'react';
import { CheckCircle2, Loader2 } from 'lucide-react';
import {
  EngineeringFeedback,
  FeedbackVerdict,
  RootCauseDecision,
} from '@opsmemory/shared';
import { useIdentity } from '@/context/IdentityContext';
import { submitInvestigationFeedback } from '@/lib/api-client';
import { ErrorBanner } from './ui/States';

export function EngineerFeedbackForm({
  investigationId,
  proposedRootCause,
  existingFeedback,
  onSubmitted,
}: {
  investigationId: string;
  proposedRootCause: string | null;
  existingFeedback: EngineeringFeedback[];
  onSubmitted: () => Promise<void> | void;
}) {
  const { identity } = useIdentity();
  const [rootCauseDecision, setRootCauseDecision] = useState<RootCauseDecision>(
    RootCauseDecision.CONFIRMED,
  );
  const [verdict, setVerdict] = useState<FeedbackVerdict>(
    FeedbackVerdict.VERIFIED_ACCURATE,
  );
  const [verifiedSuccess, setVerifiedSuccess] = useState<boolean>(true);
  const [verifiedRootCause, setVerifiedRootCause] = useState<string>(
    proposedRootCause ?? '',
  );
  const [attemptedResolution, setAttemptedResolution] = useState<string>('');
  const [resolutionNotes, setResolutionNotes] = useState<string>('');
  const [observationsText, setObservationsText] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successNotice, setSuccessNotice] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    setSuccessNotice(null);

    try {
      const observations = observationsText
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);

      const res = await submitInvestigationFeedback(
        investigationId,
        {
          verdict,
          rootCauseDecision,
          verifiedSuccess,
          verifiedRootCause: verifiedRootCause.trim() || null,
          attemptedResolution: attemptedResolution.trim() || null,
          resolutionNotes: resolutionNotes.trim(),
          additionalObservations: observations,
          submittedBy: identity.userId,
        },
        { tenantId: identity.tenantId, userId: identity.userId },
      );

      setSuccessNotice(
        `Feedback recorded (${res.feedback.memoryStatus}). Incident lifecycle updated.`,
      );
      setResolutionNotes('');
      setObservationsText('');
      await onSubmitted();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to submit feedback');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-4">
      {existingFeedback.length > 0 ? (
        <div className="space-y-2">
          <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            Recorded Engineer Feedback ({existingFeedback.length})
          </h4>
          {existingFeedback.map((fb) => (
            <div
              key={fb.id}
              className="rounded-md border border-slate-200 bg-slate-50 p-3 text-xs dark:border-slate-800 dark:bg-surface-950"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold">
                  {fb.submittedBy} &middot; {fb.rootCauseDecision} &middot;{' '}
                  {fb.verifiedSuccess ? 'Resolution Successful' : 'Resolution Unsuccessful'}
                </span>
                <span className="rounded bg-slate-200 px-2 py-0.5 font-mono text-[10px] dark:bg-slate-800">
                  Memory: {fb.memoryStatus}
                </span>
              </div>
              {fb.proposedRootCause && fb.proposedRootCause !== fb.verifiedRootCause ? (
                <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                  AI Proposed: {fb.proposedRootCause}
                </p>
              ) : null}
              {fb.verifiedRootCause ? (
                <p className="mt-1 text-slate-700 dark:text-slate-200">
                  Confirmed Root Cause: {fb.verifiedRootCause}
                </p>
              ) : null}
              <p className="mt-1 text-slate-600 dark:text-slate-300">{fb.resolutionNotes}</p>
            </div>
          ))}
        </div>
      ) : null}

      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="space-y-3 rounded-md border border-slate-200 bg-slate-50 p-4 dark:border-slate-800 dark:bg-surface-950"
      >
        <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-300">
          Submit Verified Engineering Feedback
        </h4>

        {error ? <ErrorBanner title="Feedback rejected" message={error} /> : null}
        {successNotice ? (
          <div className="flex items-center gap-2 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-200">
            <CheckCircle2 className="h-4 w-4" />
            <span>{successNotice}</span>
          </div>
        ) : null}

        <div className="grid gap-3 sm:grid-cols-3">
          <div>
            <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
              Root Cause Decision
            </label>
            <select
              value={rootCauseDecision}
              onChange={(e) => {
                const next = e.target.value as RootCauseDecision;
                setRootCauseDecision(next);
                if (next === RootCauseDecision.CONFIRMED) {
                  setVerdict(FeedbackVerdict.VERIFIED_ACCURATE);
                } else if (next === RootCauseDecision.CORRECTED) {
                  setVerdict(FeedbackVerdict.PARTIALLY_ACCURATE);
                } else {
                  setVerdict(FeedbackVerdict.INACCURATE);
                }
              }}
              className="mt-1 w-full rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-surface-900"
            >
              <option value={RootCauseDecision.CONFIRMED}>Confirm Proposed Root Cause</option>
              <option value={RootCauseDecision.CORRECTED}>Correct Proposed Root Cause</option>
              <option value={RootCauseDecision.REJECTED}>Reject Proposed Root Cause</option>
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
              Resolution Outcome
            </label>
            <select
              value={verifiedSuccess ? 'success' : 'unsuccessful'}
              onChange={(e) => setVerifiedSuccess(e.target.value === 'success')}
              className="mt-1 w-full rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-surface-900"
            >
              <option value="success">Verified Successful</option>
              <option value="unsuccessful">Unsuccessful</option>
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
              Submitting Engineer
            </label>
            <input
              type="text"
              readOnly
              value={`${identity.userId} (${identity.tenantId})`}
              className="mt-1 w-full rounded-md border border-slate-200 bg-slate-100 px-2.5 py-1.5 font-mono text-xs text-slate-600 dark:border-slate-700 dark:bg-surface-800 dark:text-slate-300"
            />
          </div>
        </div>

        <div>
          <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
            Actual / Confirmed Root Cause{' '}
            {rootCauseDecision !== RootCauseDecision.CONFIRMED ? '(Required)' : ''}
          </label>
          <input
            type="text"
            value={verifiedRootCause}
            onChange={(e) => setVerifiedRootCause(e.target.value)}
            required={rootCauseDecision !== RootCauseDecision.CONFIRMED}
            placeholder="Enter the verified root cause..."
            className="mt-1 w-full rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-surface-900"
          />
        </div>

        {!verifiedSuccess ? (
          <div>
            <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
              Unsuccessful Attempted Resolution
            </label>
            <input
              type="text"
              value={attemptedResolution}
              onChange={(e) => setAttemptedResolution(e.target.value)}
              placeholder="Describe the mitigation step that did NOT resolve the incident..."
              className="mt-1 w-full rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-surface-900"
            />
          </div>
        ) : null}

        <div>
          <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
            Resolution Notes (Required)
          </label>
          <textarea
            rows={2}
            required
            value={resolutionNotes}
            onChange={(e) => setResolutionNotes(e.target.value)}
            placeholder="Explain what resolved (or failed to resolve) the incident..."
            className="mt-1 w-full rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-surface-900"
          />
        </div>

        <div>
          <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
            Additional Troubleshooting Observations (one per line, optional)
          </label>
          <textarea
            rows={2}
            value={observationsText}
            onChange={(e) => setObservationsText(e.target.value)}
            placeholder="e.g. Checked pg_stat_activity and found idle-in-transaction connections"
            className="mt-1 w-full rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-surface-900"
          />
        </div>

        <button
          type="submit"
          disabled={submitting}
          className="inline-flex items-center gap-1.5 rounded-md bg-sky-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-sky-700 disabled:opacity-50"
        >
          {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
          Save Feedback &amp; Update Hindsight Memory
        </button>
      </form>
    </div>
  );
}
