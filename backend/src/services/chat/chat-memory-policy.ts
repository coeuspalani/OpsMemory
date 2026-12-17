import { randomUUID } from 'crypto';
import {
  IncidentMemoryExperience,
  MemoryCategory,
  MemoryVerificationResult,
} from '@opsmemory/shared';

export interface ChatMemoryRetentionDecision {
  shouldRetain: boolean;
  reason: string;
  experience?: IncidentMemoryExperience;
}

const EXPLICIT_KNOWLEDGE_PATTERNS: readonly RegExp[] = [
  /^\s*(please\s+)?remember(\s+that)?\b/i,
  /^\s*(please\s+)?note(\s+that)?\b/i,
  /\b(was|were)\s+(fixed|resolved|mitigated)\s+by\b/i,
  /\bconfirmed\s+root\s+cause\s+(was|is)\b/i,
  /\bfix\s+(was|is)\s+to\b/i,
  /\bworkaround\s*:\s*/i,
  /\blessons?\s+learned\s*:\s*/i,
];

const CASUAL_OR_QUESTION_ONLY = /^(hi|hello|hey|thanks|thank you|ok|okay|got it|cool)\b/i;

const DEFAULT_SERVICES = ['payment-service', 'order-service', 'user-service'];

export function extractMentionedService(
  message: string,
  knownServices: string[] = DEFAULT_SERVICES,
): string | null {
  const lower = message.toLowerCase();
  const candidates = Array.from(new Set([...knownServices, ...DEFAULT_SERVICES]));
  for (const svc of candidates) {
    const slug = svc.toLowerCase();
    const spaced = slug.replace(/-/g, ' ');
    if (lower.includes(slug) || (spaced !== slug && lower.includes(spaced))) {
      return svc;
    }
  }
  return null;
}

function inferCategoryFromText(text: string): MemoryCategory {
  const lower = text.toLowerCase();
  if (/db|database|postgres|connection\s+(pool|leak)|sql/.test(lower)) {
    return MemoryCategory.DATABASE;
  }
  if (/cpu|spin|thread/.test(lower)) return MemoryCategory.CPU_SATURATION;
  if (/memory|oom|heap/.test(lower)) return MemoryCategory.MEMORY_PRESSURE;
  if (/latency|slow|timeout/.test(lower)) return MemoryCategory.LATENCY;
  if (/5xx|500|error rate/.test(lower)) return MemoryCategory.ERROR_RATE;
  if (/downstream|502|504|gateway/.test(lower)) return MemoryCategory.DOWNSTREAM_FAILURE;
  if (/deploy|release|rollback/.test(lower)) return MemoryCategory.DEPLOYMENT;
  return MemoryCategory.GENERAL;
}

/**
 * Evaluates whether a conversational message contains durable engineering knowledge
 * worth persisting into Hindsight. Casual chat and pure questions are never retained.
 */
export function evaluateChatMemoryRetention(params: {
  message: string;
  tenantId: string;
  userId: string;
  activeIncidentId?: string | null;
  activeService?: string | null;
  timestamp?: string;
}): ChatMemoryRetentionDecision {
  const trimmed = params.message.trim();
  if (trimmed.length < 15 || CASUAL_OR_QUESTION_ONLY.test(trimmed)) {
    return {
      shouldRetain: false,
      reason: 'Casual message excluded by memory retention policy',
    };
  }

  const matchesExplicitPattern = EXPLICIT_KNOWLEDGE_PATTERNS.some((p) => p.test(trimmed));
  if (!matchesExplicitPattern) {
    return {
      shouldRetain: false,
      reason: 'Message is a conversational query/comment without explicit operational knowledge',
    };
  }

  const affectedService =
    extractMentionedService(trimmed) ?? params.activeService ?? 'general-infrastructure';

  const isTentative =
    /\b(suspect|suspected|maybe|might be|could be|unconfirmed|hypothesis)\b/i.test(trimmed);

  const isUnsuccessful =
    /\b(did not fix|didn't fix|failed to fix|unsuccessful|didn't work|did not work)\b/i.test(
      trimmed,
    );

  const verificationResult = isTentative
    ? MemoryVerificationResult.UNVERIFIED_HYPOTHESIS
    : isUnsuccessful
      ? MemoryVerificationResult.VERIFIED_UNSUCCESSFUL
      : MemoryVerificationResult.VERIFIED_SUCCESS;

  const cleanedKnowledge = trimmed
    .replace(/^\s*(please\s+)?(remember|note)(\s+that)?\s*/i, '')
    .trim();

  const incidentId = params.activeIncidentId || `knowledge-${randomUUID().slice(0, 8)}`;
  const nowIso = params.timestamp ?? new Date().toISOString();

  const experience: IncidentMemoryExperience = {
    tenantId: params.tenantId,
    userId: params.userId,
    incidentId,
    affectedService,
    incidentCategory: inferCategoryFromText(cleanedKnowledge),
    observedSymptoms: [cleanedKnowledge.slice(0, 450)],
    diagnosticEvidence: [`Recorded via engineer chat by ${params.userId} at ${nowIso}`],
    suspectedRootCause: cleanedKnowledge.slice(0, 900),
    confirmedRootCause:
      verificationResult === MemoryVerificationResult.UNVERIFIED_HYPOTHESIS
        ? null
        : cleanedKnowledge.slice(0, 900),
    troubleshootingSteps: [],
    resolution:
      verificationResult === MemoryVerificationResult.UNVERIFIED_HYPOTHESIS
        ? null
        : cleanedKnowledge.slice(0, 1400),
    verificationResult,
    verifiedBy:
      verificationResult === MemoryVerificationResult.UNVERIFIED_HYPOTHESIS
        ? null
        : params.userId,
    timestamp: nowIso,
  };

  return {
    shouldRetain: true,
    reason: `Explicit engineering knowledge retained (${verificationResult})`,
    experience,
  };
}
