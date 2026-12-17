import { IncidentMemoryExperience } from '@opsmemory/shared';

const SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  // PEM private keys
  {
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replacement: '[REDACTED_PRIVATE_KEY]',
  },
  // PostgreSQL / Redis / MySQL / MongoDB connection strings with credentials
  {
    pattern: /\b(postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/([^:\s/@]+):([^@\s/]+)@/gi,
    replacement: '$1://[REDACTED_USER]:[REDACTED_PASSWORD]@',
  },
  // Bearer & Basic auth headers/tokens
  {
    pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    replacement: '$1 [REDACTED_TOKEN]',
  },
  // Well-known API key prefixes (Groq gsk_, Hindsight hs_, OpenAI sk-, AWS AKIA, GitHub ghp_, Slack xox*)
  {
    pattern: /\b(gsk_[A-Za-z0-9_-]{10,}|hs_[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
    replacement: '[REDACTED_API_KEY]',
  },
  // JWT tokens (header.payload.signature)
  {
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replacement: '[REDACTED_JWT]',
  },
  // Key-value secrets in logs/JSON/env snippets
  {
    pattern:
      /\b(password|passwd|pwd|secret|api_?key|access_?token|refresh_?token|client_?secret|private_?key|auth_?token|token)\b(\s*[:=]\s*)(["']?)([^"'\s,;}{]+)\3/gi,
    replacement: '$1$2$3[REDACTED]$3',
  },
];

export function redactSensitiveText(input: string): {
  sanitized: string;
  redactionCount: number;
} {
  let sanitized = input;
  let redactionCount = 0;

  for (const { pattern, replacement } of SECRET_PATTERNS) {
    // Reset stateful global regex before matching
    pattern.lastIndex = 0;
    const matches = sanitized.match(pattern);
    if (matches && matches.length > 0) {
      redactionCount += matches.length;
      sanitized = sanitized.replace(pattern, replacement);
    }
  }

  return { sanitized, redactionCount };
}

export function sanitizeExperience(experience: IncidentMemoryExperience): {
  sanitized: IncidentMemoryExperience;
  redactedFieldsCount: number;
} {
  let redactedFieldsCount = 0;

  const clean = (value: string): string => {
    const res = redactSensitiveText(value);
    redactedFieldsCount += res.redactionCount;
    return res.sanitized;
  };

  const cleanNullable = (value: string | null): string | null => {
    if (value === null) return null;
    return clean(value);
  };

  const cleanList = (items: string[]): string[] => items.map(clean);

  const sanitized: IncidentMemoryExperience = {
    ...experience,
    observedSymptoms: cleanList(experience.observedSymptoms),
    diagnosticEvidence: cleanList(experience.diagnosticEvidence),
    suspectedRootCause: cleanNullable(experience.suspectedRootCause),
    confirmedRootCause: cleanNullable(experience.confirmedRootCause),
    troubleshootingSteps: cleanList(experience.troubleshootingSteps),
    resolution: cleanNullable(experience.resolution),
  };

  return { sanitized, redactedFieldsCount };
}
