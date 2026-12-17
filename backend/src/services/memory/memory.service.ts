import {
  IncidentMemoryExperience,
  MemoryVerificationResult,
  RecallMemoryQuery,
  RecallMemoryResult,
  ReflectMemoryQuery,
  ReflectMemoryResult,
  RetainMemoryResult,
} from '@opsmemory/shared';
import { HindsightIntegrationClient, hindsightClient } from '../../integrations/hindsight/hindsight.client';
import { MemoryReflectionService } from './memory-reflection.service';
import { MemoryRetentionService } from './memory-retention.service';
import { MemoryRetrievalService } from './memory-retrieval.service';

export interface OpsMemoryEngine {
  retainExperience(experience: IncidentMemoryExperience): Promise<RetainMemoryResult>;
  recallRelevantMemories(query: RecallMemoryQuery): Promise<RecallMemoryResult>;
  reflectOnPatterns(query: ReflectMemoryQuery): Promise<ReflectMemoryResult>;
}

/**
 * Unified Hindsight Memory Engine facade used by the future Incident Investigation Agent
 * and SRE Copilot Chatbot.
 */
export class MemoryService implements OpsMemoryEngine {
  private readonly retention: MemoryRetentionService;
  private readonly retrieval: MemoryRetrievalService;
  private readonly reflection: MemoryReflectionService;

  constructor(client: HindsightIntegrationClient = hindsightClient) {
    this.retention = new MemoryRetentionService(client);
    this.retrieval = new MemoryRetrievalService(client);
    this.reflection = new MemoryReflectionService(client);
  }

  async retainExperience(experience: IncidentMemoryExperience): Promise<RetainMemoryResult> {
    return this.retention.retainIncidentExperience(experience);
  }

  async recallRelevantMemories(query: RecallMemoryQuery): Promise<RecallMemoryResult> {
    return this.retrieval.recallRelevantMemories(query);
  }

  async reflectOnPatterns(query: ReflectMemoryQuery): Promise<ReflectMemoryResult> {
    return this.reflection.reflectOnPatterns(query);
  }

  /**
   * Stores an engineer-verified outcome (successful fix or confirmed failed attempt).
   */
  async retainVerifiedOutcome(
    experience: Omit<IncidentMemoryExperience, 'verificationResult' | 'verifiedBy'> & {
      verifiedSuccess: boolean;
      verifiedBy: string;
    },
  ): Promise<RetainMemoryResult> {
    return this.retention.retainIncidentExperience({
      ...experience,
      verificationResult: experience.verifiedSuccess
        ? MemoryVerificationResult.VERIFIED_SUCCESS
        : MemoryVerificationResult.VERIFIED_UNSUCCESSFUL,
      verifiedBy: experience.verifiedBy,
    });
  }
}

export const memoryService = new MemoryService();
