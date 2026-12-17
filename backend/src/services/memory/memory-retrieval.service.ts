import {
  MemoryVerificationResult,
  RecallMemoryQuery,
  RecallMemoryResult,
  RecalledMemoryItem,
} from '@opsmemory/shared';
import { getEnvConfig } from '../../config/env';
import {
  HindsightIntegrationClient,
  HindsightRecallFact,
  hindsightClient,
} from '../../integrations/hindsight/hindsight.client';
import { AppError } from '../../utils/app-error';
import { logger } from '../../utils/logger';
import { redactSensitiveText } from './memory-sanitizer';
import { buildMemoryTags, buildTenantBankId } from './memory-validator';

function parseVerificationResult(
  metadata?: Record<string, string>,
  tags?: string[],
): MemoryVerificationResult {
  const metaVal = metadata?.verificationResult;
  if (
    metaVal === MemoryVerificationResult.VERIFIED_SUCCESS ||
    metaVal === MemoryVerificationResult.VERIFIED_UNSUCCESSFUL ||
    metaVal === MemoryVerificationResult.UNVERIFIED_HYPOTHESIS
  ) {
    return metaVal;
  }

  if (tags?.includes(`verification:${MemoryVerificationResult.VERIFIED_SUCCESS}`)) {
    return MemoryVerificationResult.VERIFIED_SUCCESS;
  }
  if (tags?.includes(`verification:${MemoryVerificationResult.VERIFIED_UNSUCCESSFUL}`)) {
    return MemoryVerificationResult.VERIFIED_UNSUCCESSFUL;
  }

  return MemoryVerificationResult.UNVERIFIED_HYPOTHESIS;
}

export function mapRecallFactToMemoryItem(fact: HindsightRecallFact): RecalledMemoryItem {
  const metadata = fact.metadata ?? {};
  const tags = fact.tags ?? [];
  const rawScore = fact.scores?.reranker;
  const score = typeof rawScore === 'number' ? rawScore : 1;

  return {
    id: fact.id,
    text: fact.text,
    score,
    factType: fact.type ?? 'experience',
    incidentId: metadata.incidentId,
    affectedService: metadata.affectedService,
    incidentCategory: metadata.incidentCategory,
    verificationResult: parseVerificationResult(metadata, tags),
    suspectedRootCause: metadata.suspectedRootCause ?? null,
    confirmedRootCause: metadata.confirmedRootCause ?? null,
    resolution: metadata.resolution ?? null,
    occurredAt: fact.occurred_start ?? metadata.timestamp,
    tags,
    metadata,
  };
}

function buildRecallQueryText(query: RecallMemoryQuery): string {
  const parts: string[] = [];

  if (query.affectedService?.trim()) {
    parts.push(`Service: ${query.affectedService.trim()}`);
  }
  if (query.symptoms && query.symptoms.length > 0) {
    parts.push(`Symptoms: ${query.symptoms.join('; ')}`);
  }
  if (query.errorDescriptions && query.errorDescriptions.length > 0) {
    parts.push(`Errors: ${query.errorDescriptions.join('; ')}`);
  }
  if (query.diagnosticEvidence && query.diagnosticEvidence.length > 0) {
    parts.push(`Evidence: ${query.diagnosticEvidence.join('; ')}`);
  }
  if (query.userQuestion?.trim()) {
    parts.push(`Question: ${query.userQuestion.trim()}`);
  }

  const rawQuery = parts.join('\n').trim();
  if (!rawQuery) {
    throw AppError.validation(
      'Recall query requires at least one of affectedService, symptoms, errorDescriptions, diagnosticEvidence, or userQuestion',
    );
  }

  return redactSensitiveText(rawQuery).sanitized;
}

export class MemoryRetrievalService {
  constructor(private readonly client: HindsightIntegrationClient = hindsightClient) {}

  async recallRelevantMemories(query: RecallMemoryQuery): Promise<RecallMemoryResult> {
    if (!query.tenantId?.trim()) {
      throw AppError.validation('tenantId is required for memory retrieval');
    }

    const bankId = buildTenantBankId(query.tenantId);
    const searchQuery = buildRecallQueryText(query);
    const minScore = query.minScore ?? getEnvConfig().HINDSIGHT_RECALL_MIN_SCORE;
    const limit = query.limit ?? 10;
    const includeUnsuccessful = query.includeUnsuccessful ?? true;

    const tags = buildMemoryTags({
      tenantId: query.tenantId,
      userId: query.userId,
      affectedService: query.affectedService,
      verificationResult: query.onlyVerifiedSuccesses
        ? MemoryVerificationResult.VERIFIED_SUCCESS
        : undefined,
    });

    if (!this.client.isConfigured()) {
      logger.warn('Hindsight not configured; returning degraded empty recall result', {
        bankId,
      });
      return {
        bankId,
        memories: [],
        verifiedSuccesses: [],
        unsuccessfulAttempts: [],
        unverifiedHypotheses: [],
        degraded: true,
        degradedReason: 'Hindsight service is not configured',
      };
    }

    try {
      const response = await this.client.recall(bankId, query.tenantId, searchQuery, {
        budget: query.budget ?? 'mid',
        maxTokens: 2048,
        tags,
        tagsMatch: 'all_strict',
      });

      const expectedService = query.affectedService?.trim().toLowerCase();

      const filtered = (response.results ?? [])
        .map(mapRecallFactToMemoryItem)
        .filter((item) => {
          if (item.score < minScore) {
            return false;
          }
          if (
            expectedService &&
            item.affectedService &&
            item.affectedService.toLowerCase() !== expectedService
          ) {
            return false;
          }
          if (!includeUnsuccessful && item.verificationResult === MemoryVerificationResult.VERIFIED_UNSUCCESSFUL) {
            return false;
          }
          if (
            query.onlyVerifiedSuccesses &&
            item.verificationResult !== MemoryVerificationResult.VERIFIED_SUCCESS
          ) {
            return false;
          }
          return true;
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, limit);

      const verifiedSuccesses = filtered.filter(
        (m) => m.verificationResult === MemoryVerificationResult.VERIFIED_SUCCESS,
      );
      const unsuccessfulAttempts = filtered.filter(
        (m) => m.verificationResult === MemoryVerificationResult.VERIFIED_UNSUCCESSFUL,
      );
      const unverifiedHypotheses = filtered.filter(
        (m) => m.verificationResult === MemoryVerificationResult.UNVERIFIED_HYPOTHESIS,
      );

      logger.info('Recalled historical memories from Hindsight', {
        bankId,
        totalReturned: filtered.length,
        verifiedSuccessCount: verifiedSuccesses.length,
        unsuccessfulCount: unsuccessfulAttempts.length,
      });

      return {
        bankId,
        memories: filtered,
        verifiedSuccesses,
        unsuccessfulAttempts,
        unverifiedHypotheses,
        degraded: false,
      };
    } catch (err) {
      logger.error('Hindsight recall failed; degrading gracefully', {
        bankId,
        error: err,
      });
      return {
        bankId,
        memories: [],
        verifiedSuccesses: [],
        unsuccessfulAttempts: [],
        unverifiedHypotheses: [],
        degraded: true,
        degradedReason: err instanceof Error ? err.message : 'Hindsight unavailable',
      };
    }
  }
}

export const memoryRetrievalService = new MemoryRetrievalService();
