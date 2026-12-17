import {
  ReflectMemoryQuery,
  ReflectMemoryResult,
} from '@opsmemory/shared';
import {
  HindsightIntegrationClient,
  hindsightClient,
} from '../../integrations/hindsight/hindsight.client';
import { AppError } from '../../utils/app-error';
import { logger } from '../../utils/logger';
import { mapRecallFactToMemoryItem } from './memory-retrieval.service';
import { redactSensitiveText } from './memory-sanitizer';
import { buildMemoryTags, buildTenantBankId } from './memory-validator';

export class MemoryReflectionService {
  constructor(private readonly client: HindsightIntegrationClient = hindsightClient) {}

  async reflectOnPatterns(query: ReflectMemoryQuery): Promise<ReflectMemoryResult> {
    if (!query.tenantId?.trim()) {
      throw AppError.validation('tenantId is required for memory reflection');
    }
    if (!query.topic?.trim()) {
      throw AppError.validation('topic is required for memory reflection');
    }

    const bankId = buildTenantBankId(query.tenantId);
    const sanitizedTopic = redactSensitiveText(query.topic.trim()).sanitized;
    const serviceScope = query.affectedService?.trim()
      ? ` for service "${query.affectedService.trim()}"`
      : '';

    const reflectionPrompt = [
      `Analyze historical SRE incidents${serviceScope} regarding: ${sanitizedTopic}.`,
      'Identify recurring failure patterns (such as repeated database connection exhaustion, post-deployment regressions, or recurring memory pressure).',
      'Explicitly distinguish verified root causes and successful fixes from unverified hypotheses and unsuccessful troubleshooting attempts.',
    ].join(' ');

    const tags = buildMemoryTags({
      tenantId: query.tenantId,
      userId: query.userId,
      affectedService: query.affectedService,
    });

    if (!this.client.isConfigured()) {
      logger.warn('Hindsight not configured; returning degraded reflection result', {
        bankId,
      });
      return {
        bankId,
        synthesis: '',
        supportingMemories: [],
        degraded: true,
        degradedReason: 'Hindsight service is not configured',
      };
    }

    try {
      const response = await this.client.reflect(bankId, query.tenantId, reflectionPrompt, {
        budget: query.budget ?? 'mid',
        maxTokens: 1500,
        tags,
        tagsMatch: 'all_strict',
        includeFacts: query.includeFacts ?? true,
      });

      const supportingMemories = (response.based_on?.memories ?? []).map(
        mapRecallFactToMemoryItem,
      );

      logger.info('Completed Hindsight pattern reflection', {
        bankId,
        affectedService: query.affectedService,
        supportingFactsCount: supportingMemories.length,
      });

      return {
        bankId,
        synthesis: response.text ?? '',
        supportingMemories,
        degraded: false,
      };
    } catch (err) {
      logger.error('Hindsight reflect failed; degrading gracefully', {
        bankId,
        error: err,
      });
      return {
        bankId,
        synthesis: '',
        supportingMemories: [],
        degraded: true,
        degradedReason: err instanceof Error ? err.message : 'Hindsight unavailable',
      };
    }
  }
}

export const memoryReflectionService = new MemoryReflectionService();
