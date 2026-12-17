# My Sanitizer Caught Postgres Passwords Heading Into Hindsight

The first time I wired live incident logs and engineer chat into persistent memory, my pre-write sanitizer caught a `postgresql://` connection string with embedded credentials and an API token buried inside an error payload. That single log line convinced me to stop treating agent memory like an append-only database and start treating it like a security and data-hygiene boundary.

When you build an operations platform that automatically investigates outages, recalls past incidents, and learns from on-call engineers, the hardest problem is rarely the LLM call. The hard problem is deciding what deserves to enter long-term memory, what must be scrubbed before it leaves your VPC, and how to stop yesterday's wrong guess from becoming tomorrow's confident outage diagnosis.

## What OpsMemory Does and How It Hangs Together

OpsMemory is a TypeScript incident intelligence platform built as a modular Node.js and Express monolith backed by PostgreSQL, with a Next.js dashboard on the front end and Prometheus, Promtail, Loki, and Grafana handling observability.

The workflow starts with monitoring infrastructure rather than manual ticket forms. Grafana evaluates five alert rules against scraped service metrics—covering HTTP 5xx error rates, P95 latency, CPU saturation, database connection pool exhaustion, and service availability—and fires a webhook to `WebhookService` whenever an SLO breaks. The backend validates the payload with Zod, computes a deterministic SHA-256 fingerprint over the alert name, service, environment, and sorted labels so alert storms collapse onto a single incident record, and hands the new incident to `AgentOrchestrator`.

From there, `AgentOrchestrator` runs five explicit stages with per-stage timeouts, controlled retries, and PostgreSQL state persistence:

1. **`DiagnosticAgent`** queries real Prometheus time-series metrics (comparing the incident window against a prior baseline) and fetches matching error and warning logs from Loki.
2. **`MemoryRetrievalAgent`** queries [the open-source Hindsight repository](https://github.com/vectorize-io/hindsight) to pull relevant historical incidents and cross-incident pattern reflections.
3. **`RootCauseAnalysisAgent`** passes live telemetry and recalled historical context to Groq LLM inference, producing ranked hypotheses with supporting, contradicting, and missing evidence.
4. **`ResolutionAgent`** generates safe, reversible troubleshooting steps and verification commands—never autonomous infrastructure mutations.
5. **`LearningService`** captures engineer confirmations, rejections, or root-cause corrections and writes the distilled, verified outcome back into persistent memory.

Alongside automated triage, a conversational Copilot shares the same underlying tools, PostgreSQL investigation records, and Hindsight memory banks so engineers can ask follow-up questions across separate sessions without re-explaining the outage. Understanding [what persistent agent memory actually requires](https://vectorize.io/what-is-agent-memory) shaped every boundary in this codebase: persistent memory only helps an on-call team when it separates verified operational experience from transient noise.

## The Real Problem: Production Telemetry Is Dirty and Ambiguous

In early prototypes of incident tooling, it is tempting to concatenate Prometheus outputs, Loki log lines, and chat transcripts, send them straight to an embedding or memory API, and move on. That fails quickly in real environments for four reasons:

- **Logs leak secrets constantly.** Stack traces and HTTP client errors routinely carry `Bearer` headers, database URIs, JWTs, and provider keys like `gsk_` or `hs_`. Persisting raw telemetry turns your memory store into a secondary credential leak across future engineering sessions.
- **Raw logs drown out signal.** Dumping 400 lines of repetitive stdout turns retrieval into keyword soup. Loki already holds raw logs; persistent memory needs distilled symptoms, root causes, and verified outcomes.
- **Unverified LLM hypotheses masquerade as truth.** If an investigation fails or an engineer only says *"maybe it's DNS"*, promoting that guess as a confirmed fix guarantees the agent will repeat bad advice next month.
- **Unscoped memory causes tenant bleed and false analogies.** Two services—or the same service weeks apart—can emit identical HTTP 500 alerts for unrelated causes, such as connection pool exhaustion versus an upstream network timeout.

Fixing these four problems took far more engineering than wiring up the LLM prompts. Debugging stateful regexes, locking down Zod refinements, and reconciling conflicting telemetry signals forced me to build explicit guardrails around every call into Hindsight.

## Building a Memory Hygiene Boundary Around Hindsight

Every interaction with the memory layer flows through `MemoryService`, which splits responsibilities across `MemoryValidation`, `MemorySanitizer`, `MemoryRetentionService`, `MemoryRetrievalService`, and `MemoryReflectionService`. Rather than letting agents call the Hindsight SDK directly, `HindsightIntegrationClient` wraps bank provisioning, `retain`, `recall`, and `reflect` with bounded timeouts, selective retries on HTTP 429 and 5xx errors, and latency telemetry recorded into PostgreSQL.

### 1. Scrubbing Secrets on Both Write and Read Paths

The first guardrail sits in `backend/src/services/memory/memory-sanitizer.ts`. Before any incident experience is retained—and before any user question or symptom string is sent as a recall query—it passes through six compiled patterns covering PEM private keys, database connection URIs, auth headers, API key prefixes, JWTs, and key-value secret assignments:

```ts
const SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  {
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replacement: '[REDACTED_PRIVATE_KEY]',
  },
  {
    pattern: /\b(postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/([^:\s/@]+):([^@\s/]+)@/gi,
    replacement: '$1://[REDACTED_USER]:[REDACTED_PASSWORD]@',
  },
  {
    pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    replacement: '$1 [REDACTED_TOKEN]',
  },
  {
    pattern: /\b(gsk_[A-Za-z0-9_-]{10,}|hs_[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
    replacement: '[REDACTED_API_KEY]',
  },
];

export function redactSensitiveText(input: string): {
  sanitized: string;
  redactionCount: number;
} {
  let sanitized = input;
  let redactionCount = 0;

  for (const { pattern, replacement } of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    const matches = sanitized.match(pattern);
    if (matches && matches.length > 0) {
      redactionCount += matches.length;
      sanitized = sanitized.replace(pattern, replacement);
    }
  }

  return { sanitized, redactionCount };
}
```

Resetting `pattern.lastIndex = 0` looks trivial, yet forgetting it with `/g` flags in JS is a classic bug where every second call can miss a match. Equally important is running `redactSensitiveText` inside `buildRecallQueryText` in `MemoryRetrievalService`, not just during writes. Engineers routinely paste error snippets straight from terminals into chatbot queries; scrubbing queries prevents accidental exfiltration in search telemetry too.

### 2. Blocking Raw Log Dumps and Self-Verifying Agents

Once text is scrubbed, `validateIncidentExperience` in `backend/src/services/memory/memory-validator.ts` enforces structural rules using Zod. First, `DistilledLineSchema` rejects any symptom, evidence line, or troubleshooting step longer than 5 lines or 500 characters—stopping callers from cramming raw Loki log dumps into memory. Second, a `superRefine` pass strictly separates unconfirmed hypotheses from engineer-verified facts:

```ts
const NON_HUMAN_VERIFIERS = new Set(['ai', 'llm', 'auto', 'automated', 'system', 'agent', 'bot']);

if (data.verificationResult === MemoryVerificationResult.UNVERIFIED_HYPOTHESIS) {
  if (data.confirmedRootCause !== null && data.confirmedRootCause.length > 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['confirmedRootCause'],
      message:
        'confirmedRootCause must be null for UNVERIFIED_HYPOTHESIS; use suspectedRootCause until verified by an engineer',
    });
  }
}

if (isVerified) {
  const verifier = data.verifiedBy?.trim();
  if (!verifier || NON_HUMAN_VERIFIERS.has(verifier.toLowerCase())) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['verifiedBy'],
      message:
        'LLM or automated agents cannot self-verify memory entries; engineer confirmation is required',
    });
  }
}
```

That `NON_HUMAN_VERIFIERS` check exists because automated pipelines tend to drift toward shortcuts over time. Someone eventually passes `verifiedBy: 'system'` to satisfy a required field, and suddenly unconfirmed guesses get recalled with full authority. Enforcing this at schema validation makes self-verification fail loudly with a `VALIDATION_ERROR`.

### 3. Distilled Retention, Tenant Isolation, and Failed-Fix Warnings

When retention proceeds, I leaned heavily on the patterns described in the [Hindsight developer documentation](https://hindsight.vectorize.io/): isolated memory banks per tenant (`opsmemory-tenant-<id>`), explicit `tags` matched via `tagsMatch: 'all_strict'`, and structured `metadata` alongside a concise human-readable narrative.

One design choice that paid off immediately in `MemoryRetentionService` is keeping unsuccessful fixes in memory while labeling them unmistakably so neither the LLM nor an engineer mistakes them for working solutions:

```ts
if (exp.resolution) {
  const label =
    exp.verificationResult === 'VERIFIED_UNSUCCESSFUL'
      ? 'Attempted Resolution (UNSUCCESSFUL - DO NOT RECOMMEND AS FIX)'
      : 'Resolution';
  sections.push(`${label}: ${exp.resolution}`);
}

const contentHash = createHash('sha256')
  .update(`${narrative}:${sanitized.timestamp}`)
  .digest('hex')
  .slice(0, 12);

await this.client.retain(bankId, sanitized.tenantId, narrative, {
  timestamp: sanitized.timestamp,
  context: `sre-incident:${sanitized.affectedService}:${sanitized.incidentCategory}`,
  metadata,
  tags,
  documentId: `incident-${sanitized.incidentId}-${sanitized.verificationResult.toLowerCase()}-${contentHash}`,
});
```

Pairing that `documentId` hash with `LearningService`'s `computeFeedbackIdempotencyKey` solves two problems at once: retrying a failed webhook or feedback submission does not duplicate memories in Hindsight, and correcting a wrong root cause later writes a new verified record rather than silently overwriting the earlier hypothesis. We preserve the full audit trail of what the agent suspected versus what actually fixed production.

### 4. Filtering Conversational Noise and Comparing Signals

The conversational Copilot creates a subtler memory trap. If an engineer types *"ok"*, *"hello"*, or *"why did payment-service fail?"*, persisting those turns pollutes Hindsight with conversational chatter. `chat-memory-policy.ts` drops casual greetings and pure questions via `CASUAL_OR_QUESTION_ONLY` and only triggers retention when a message matches explicit knowledge patterns like *"remember that..."* or *"was fixed by..."*—still routing tentative phrasing like *"maybe"* or *"suspect"* into `UNVERIFIED_HYPOTHESIS`.

On the retrieval side, `MemoryRetrievalAgent` refuses to treat high vector/reranker similarity as proof of an identical root cause. Inside `compareHistoricalVsCurrent` (`backend/src/agents/memory-retrieval.agent.ts`), the agent checks whether the historical memory's technical signals actually align with current Prometheus anomalies and Loki errors:

```ts
if (
  historicalSignals.hasDbPoolSaturation &&
  currentSignals.hasNetworkOrDownstreamIssue &&
  !currentSignals.hasDbPoolSaturation
) {
  differences.push(
    'Historical incident was caused by database connection pool saturation, whereas current telemetry indicates network or downstream connectivity failures without DB pool exhaustion.',
  );
}
```

When those signals diverge, the retrieved memory still surfaces for context, but it arrives attached to an explicit `cautionNotice` telling both `RootCauseAnalysisAgent` and the engineer why the old fix probably does not apply here.

## What Happens During a Real Incident and Follow-Up Session

Suppose `payment-service` exhausts its database connection pool. Within twenty seconds, Grafana triggers `DatabaseConnectionExhaustion` (`SEV1`) and posts to `/api/v1/webhooks/grafana`. `DiagnosticAgent` queries `db_connection_utilization_ratio` and `http_errors_total` in Prometheus, then pulls recent `error` and `warn` logs from Loki. Even if a log line includes a `postgresql://opsmemory:secret@postgres:5432/payments` URI, `sanitizeExperience` scrubs the credentials before retention touches Hindsight and records `redactedFieldsCount`.

Next, `MemoryRetrievalAgent` calls Hindsight `recall` scoped to that tenant's bank and service tags, splitting results into `verifiedSuccesses`, `unsuccessfulAttempts`, and `unverifiedHypotheses` filtered by `HINDSIGHT_RECALL_MIN_SCORE`, and optionally runs `reflect` for cross-incident patterns. Groq then produces ranked hypotheses citing live metrics, logs, and historical memory IDs.

Later in `/chat`, an engineer asks: *"Why did payment-service fail, and have we seen this before?"* `ConversationalIntelligenceService` runs allow-listed tools (`get_incident_details`, `query_prometheus_metrics`, `query_loki_logs`, `recall_historical_incidents`) and separates live evidence, historical memory, LLM interpretation, and engineer feedback. If the engineer replies tomorrow, *"Restarting the pod didn't fix it; closing leaked transactions resolved the issue"*, `LearningService` validates their human `verifiedBy` identity, saves the failed attempt as `VERIFIED_UNSUCCESSFUL`, and retains the verified fix in Hindsight.

When Hindsight is unreachable or times out, `HindsightIntegrationClient` logs telemetry via `diagnosticsTracker`, returns `degraded: true`, and lets `AgentOrchestrator` finish triage from live Prometheus and Loki evidence without inventing fake memories.

## Lessons Learned

- **Treat memory as an untrusted ingress boundary, not a trusted cache.** Scrub secrets on both `retain` writes and `recall` queries, reject multi-line raw log dumps, and reset stateful `/g` regex `lastIndex` cursors so credentials never slip through.
- **Forbid self-verification at the schema layer.** Require a human `verifiedBy` identifier in Zod and keep `confirmedRootCause` strictly `null` until an engineer validates the outcome.
- **Negative memory is operational gold when clearly tagged.** Retaining `VERIFIED_UNSUCCESSFUL` attempts prevents repeated wasted restarts during an outage, as long as retrieval buckets separate them from verified resolutions.
- **Never rely on symptom similarity alone.** Comparing historical signal profiles against current telemetry (`compareHistoricalVsCurrent`) stops Hindsight recall from misleading RCA when two distinct failures share the same HTTP 500 symptom.
- **Degrade visibly when any dependency drops.** Keeping incident diagnostics operational without memory—and surfacing the exact failing stage in developer diagnostics—makes an AI-assisted SRE platform safe enough to trust when production is actually on fire.
