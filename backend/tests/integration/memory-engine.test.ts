import { beforeEach, describe, expect, it } from 'vitest';
import {
  IncidentMemoryExperience,
  MemoryCategory,
  MemoryVerificationResult,
} from '@opsmemory/shared';
import { resetEnvConfigCache } from '../../src/config/env';
import {
  HindsightBankConfig,
  HindsightIntegrationClient,
  HindsightRecallFact,
  HindsightRecallOptions,
  HindsightReflectOptions,
  HindsightRetainOptions,
  HindsightSdkAdapter,
} from '../../src/integrations/hindsight/hindsight.client';
import { MemoryService } from '../../src/services/memory/memory.service';

interface StoredBankRecord extends HindsightRecallFact {
  bankId: string;
}

/**
 * Behavioral in-memory test double implementing the official @vectorize-io/hindsight-client
 * contract (createBank, retain, recall, reflect) with bank isolation, tag matching, and lexical scoring.
 */
class InMemoryHindsightSdk implements HindsightSdkAdapter {
  public readonly banks = new Map<string, HindsightBankConfig>();
  public readonly records: StoredBankRecord[] = [];
  public failNextWith: Error | null = null;

  async createBank(bankId: string, config?: HindsightBankConfig): Promise<unknown> {
    if (this.failNextWith) throw this.failNextWith;
    this.banks.set(bankId, config ?? {});
    return { bankId };
  }

  async retain(
    bankId: string,
    content: string,
    options?: HindsightRetainOptions,
  ): Promise<unknown> {
    if (this.failNextWith) throw this.failNextWith;
    const id = `mem-${this.records.length + 1}`;
    this.records.push({
      bankId,
      id,
      text: content,
      type: 'experience',
      context: options?.context,
      metadata: options?.metadata ?? {},
      tags: options?.tags ?? [],
      occurred_start:
        options?.timestamp instanceof Date
          ? options.timestamp.toISOString()
          : options?.timestamp,
    });
    return { id };
  }

  async recall(
    bankId: string,
    query: string,
    options?: HindsightRecallOptions,
  ): Promise<{ results: HindsightRecallFact[] }> {
    if (this.failNextWith) throw this.failNextWith;

    const queryTokens = query
      .toLowerCase()
      .split(/\W+/)
      .filter((t) => t.length > 2);

    const results = this.records
      .filter((rec) => rec.bankId === bankId)
      .filter((rec) => {
        if (!options?.tags || options.tags.length === 0) return true;
        const recTags = rec.tags ?? [];
        if (options.tagsMatch === 'all_strict' || options.tagsMatch === 'all') {
          return options.tags.every((tag) => recTags.includes(tag));
        }
        return options.tags.some((tag) => recTags.includes(tag));
      })
      .map((rec) => {
        const lowerText = rec.text.toLowerCase();
        const hits = queryTokens.filter((token) => lowerText.includes(token)).length;
        const score = queryTokens.length > 0 ? hits / queryTokens.length : 0;
        return {
          ...rec,
          scores: { reranker: Math.round(score * 100) / 100 },
        };
      });

    return { results };
  }

  async reflect(
    bankId: string,
    query: string,
    options?: HindsightReflectOptions,
  ): Promise<{ text: string; based_on?: { memories?: HindsightRecallFact[] } }> {
    if (this.failNextWith) throw this.failNextWith;
    const recalled = await this.recall(bankId, query, {
      tags: options?.tags,
      tagsMatch: options?.tagsMatch,
    });

    const summary = recalled.results
      .map((m) => `- [${m.metadata?.verificationResult}] ${m.metadata?.confirmedRootCause || m.metadata?.suspectedRootCause}`)
      .join('\n');

    return {
      text: `Pattern synthesis across ${recalled.results.length} incident memories:\n${summary}`,
      based_on: {
        memories: options?.includeFacts ? recalled.results : [],
      },
    };
  }
}

function buildExperience(
  overrides: Partial<IncidentMemoryExperience> = {},
): IncidentMemoryExperience {
  return {
    tenantId: 'acme-prod',
    incidentId: 'inc-101',
    affectedService: 'order-service',
    incidentCategory: MemoryCategory.DATABASE,
    observedSymptoms: ['Database connection pool exhausted', 'HTTP 503 on POST /orders'],
    diagnosticEvidence: ['db_connection_utilization_ratio reached 1.0'],
    suspectedRootCause: 'Connection leak in order checkout',
    confirmedRootCause: 'Unindexed query held connections open under load',
    troubleshootingSteps: ['Checked Prometheus db_connections_active', 'Reviewed slow queries'],
    resolution: 'Added composite index on orders(user_id, created_at)',
    verificationResult: MemoryVerificationResult.VERIFIED_SUCCESS,
    verifiedBy: 'engineer@acme.io',
    timestamp: '2026-12-16T01:00:00.000Z',
    ...overrides,
  };
}

describe('Hindsight Memory Engine Integration Scenarios', () => {
  beforeEach(() => {
    process.env.DATABASE_URL = 'postgresql://opsmemory:pass@localhost:5432/opsmemory';
    process.env.HINDSIGHT_API_URL = 'http://localhost:8888';
    process.env.HINDSIGHT_RECALL_MIN_SCORE = '0.2';
    resetEnvConfigCache();
  });

  it('Scenario 1 & 2: retains an incident experience (redacting secrets) and retrieves it for a similar future incident', async () => {
    const sdk = new InMemoryHindsightSdk();
    const client = new HindsightIntegrationClient(sdk);
    const memory = new MemoryService(client);

    const retained = await memory.retainExperience(
      buildExperience({
        diagnosticEvidence: [
          'Pool saturated at 12/12 on postgresql://opsmemory:secretPass99@postgres:5432/app',
        ],
      }),
    );

    expect(retained.retained).toBe(true);
    expect(retained.degraded).toBe(false);
    expect(retained.redactedFieldsCount).toBe(1);
    expect(sdk.records[0]?.text).not.toContain('secretPass99');

    const recalled = await memory.recallRelevantMemories({
      tenantId: 'acme-prod',
      affectedService: 'order-service',
      symptoms: ['Database connection pool exhausted', 'HTTP 503'],
      errorDescriptions: ['POST /orders failing with pool saturation'],
    });

    expect(recalled.degraded).toBe(false);
    expect(recalled.verifiedSuccesses).toHaveLength(1);
    expect(recalled.verifiedSuccesses[0]).toMatchObject({
      incidentId: 'inc-101',
      affectedService: 'order-service',
      verificationResult: MemoryVerificationResult.VERIFIED_SUCCESS,
      confirmedRootCause: 'Unindexed query held connections open under load',
      resolution: 'Added composite index on orders(user_id, created_at)',
    });
  });

  it('Scenario 3: unrelated incident or different tenant does not receive irrelevant memories', async () => {
    const sdk = new InMemoryHindsightSdk();
    const memory = new MemoryService(new HindsightIntegrationClient(sdk));

    await memory.retainExperience(buildExperience({ tenantId: 'acme-prod', affectedService: 'order-service' }));

    // Unrelated service within same tenant
    const wrongServiceRecall = await memory.recallRelevantMemories({
      tenantId: 'acme-prod',
      affectedService: 'payment-service',
      symptoms: ['TLS certificate expired'],
    });
    expect(wrongServiceRecall.memories).toHaveLength(0);

    // Different tenant isolation
    const otherTenantRecall = await memory.recallRelevantMemories({
      tenantId: 'beta-corp',
      affectedService: 'order-service',
      symptoms: ['Database connection pool exhausted'],
    });
    expect(otherTenantRecall.memories).toHaveLength(0);
  });

  it('Scenario 4: unsuccessful resolution is never returned as a verified success', async () => {
    const sdk = new InMemoryHindsightSdk();
    const memory = new MemoryService(new HindsightIntegrationClient(sdk));

    await memory.retainVerifiedOutcome({
      tenantId: 'acme-prod',
      incidentId: 'inc-202',
      affectedService: 'payment-service',
      incidentCategory: MemoryCategory.LATENCY,
      observedSymptoms: ['High P95 response latency on /payments/charge'],
      diagnosticEvidence: ['P95 latency spiked to 3.4s'],
      suspectedRootCause: 'Thread pool starvation',
      confirmedRootCause: 'Downstream payment gateway throttling',
      troubleshootingSteps: ['Increased HTTP keep-alive pool size'],
      resolution: 'Increased keep-alive pool size (did not reduce latency)',
      verifiedSuccess: false,
      verifiedBy: 'sre-bob@acme.io',
      timestamp: '2026-12-16T02:00:00.000Z',
    });

    const recallAll = await memory.recallRelevantMemories({
      tenantId: 'acme-prod',
      affectedService: 'payment-service',
      symptoms: ['High P95 response latency'],
    });

    expect(recallAll.verifiedSuccesses).toHaveLength(0);
    expect(recallAll.unsuccessfulAttempts).toHaveLength(1);
    expect(recallAll.unsuccessfulAttempts[0]?.verificationResult).toBe(
      MemoryVerificationResult.VERIFIED_UNSUCCESSFUL,
    );

    const recallVerifiedOnly = await memory.recallRelevantMemories({
      tenantId: 'acme-prod',
      affectedService: 'payment-service',
      symptoms: ['High P95 response latency'],
      onlyVerifiedSuccesses: true,
    });
    expect(recallVerifiedOnly.memories).toHaveLength(0);
    expect(recallVerifiedOnly.verifiedSuccesses).toHaveLength(0);
  });

  it('Scenario 5: handles Hindsight unavailability gracefully across retain, recall, and reflect', async () => {
    const sdk = new InMemoryHindsightSdk();
    sdk.failNextWith = new Error('ECONNREFUSED 127.0.0.1:8888');
    const memory = new MemoryService(new HindsightIntegrationClient(sdk));

    const retainRes = await memory.retainExperience(buildExperience());
    expect(retainRes.retained).toBe(false);
    expect(retainRes.degraded).toBe(true);
    expect(retainRes.degradedReason).toBeDefined();

    const recallRes = await memory.recallRelevantMemories({
      tenantId: 'acme-prod',
      affectedService: 'order-service',
      symptoms: ['HTTP 503'],
    });
    expect(recallRes.degraded).toBe(true);
    expect(recallRes.memories).toEqual([]);

    const reflectRes = await memory.reflectOnPatterns({
      tenantId: 'acme-prod',
      affectedService: 'order-service',
      topic: 'Repeated database connection failures',
    });
    expect(reflectRes.degraded).toBe(true);
    expect(reflectRes.synthesis).toBe('');
  });

  it('Reflects across historical incidents to identify recurring patterns', async () => {
    const sdk = new InMemoryHindsightSdk();
    const memory = new MemoryService(new HindsightIntegrationClient(sdk));

    await memory.retainExperience(buildExperience({ incidentId: 'inc-301' }));
    await memory.retainExperience(
      buildExperience({
        incidentId: 'inc-302',
        timestamp: '2026-12-16T02:30:00.000Z',
        confirmedRootCause: 'Connection pool size too small after deploy v2.4.1',
      }),
    );

    const reflection = await memory.reflectOnPatterns({
      tenantId: 'acme-prod',
      affectedService: 'order-service',
      topic: 'Repeated database connection failures',
      includeFacts: true,
    });

    expect(reflection.degraded).toBe(false);
    expect(reflection.supportingMemories).toHaveLength(2);
    expect(reflection.synthesis).toContain('Pattern synthesis across 2 incident memories');
  });
});
