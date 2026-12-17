import { describe, expect, it } from 'vitest';
import {
  ErrorCode,
  IncidentMemoryExperience,
  MemoryCategory,
  MemoryVerificationResult,
} from '@opsmemory/shared';
import {
  redactSensitiveText,
  sanitizeExperience,
} from '../../src/services/memory/memory-sanitizer';
import {
  buildMemoryTags,
  buildTenantBankId,
  validateIncidentExperience,
} from '../../src/services/memory/memory-validator';

function createBaseExperience(
  overrides: Partial<IncidentMemoryExperience> = {},
): IncidentMemoryExperience {
  return {
    tenantId: 'acme-prod',
    userId: 'sre-alice',
    incidentId: '11111111-1111-4111-8111-111111111111',
    affectedService: 'order-service',
    incidentCategory: MemoryCategory.DATABASE,
    observedSymptoms: ['HTTP 503 on POST /orders', 'db_connection_utilization_ratio = 1.0'],
    diagnosticEvidence: ['Connection pool saturated at 12/12 active connections'],
    suspectedRootCause: 'Long-running transaction lock on orders table',
    confirmedRootCause: 'Missing index caused connection pool exhaustion during traffic burst',
    troubleshootingSteps: ['Checked Prometheus db_connections_active', 'Inspected pg_stat_activity'],
    resolution: 'Added composite index on orders(user_id, created_at) and restarted pool',
    verificationResult: MemoryVerificationResult.VERIFIED_SUCCESS,
    verifiedBy: 'alice@acme.io',
    timestamp: '2026-12-16T02:55:00.000Z',
    ...overrides,
  };
}

describe('Memory Validation & Sanitization', () => {
  it('rejects raw log stream dumps in diagnosticEvidence', () => {
    const rawLogs = Array.from({ length: 8 }, (_, i) => `2026-12-16 log line ${i}`).join('\n');
    expect(() =>
      validateIncidentExperience(
        createBaseExperience({ diagnosticEvidence: [rawLogs] }),
      ),
    ).toThrow(/Invalid incident memory experience/);
  });

  it('prevents LLM or automated agents from marking memories as verified', () => {
    expect(() =>
      validateIncidentExperience(
        createBaseExperience({
          verificationResult: MemoryVerificationResult.VERIFIED_SUCCESS,
          verifiedBy: 'llm',
        }),
      ),
    ).toThrow(/Invalid incident memory experience/);

    try {
      validateIncidentExperience(
        createBaseExperience({
          verificationResult: MemoryVerificationResult.VERIFIED_SUCCESS,
          verifiedBy: 'auto',
        }),
      );
    } catch (err) {
      expect(err).toMatchObject({ code: ErrorCode.VALIDATION_ERROR, statusCode: 400 });
    }
  });

  it('requires confirmedRootCause to be null for UNVERIFIED_HYPOTHESIS', () => {
    expect(() =>
      validateIncidentExperience(
        createBaseExperience({
          verificationResult: MemoryVerificationResult.UNVERIFIED_HYPOTHESIS,
          confirmedRootCause: 'Should not be allowed yet',
          verifiedBy: null,
        }),
      ),
    ).toThrow(/Invalid incident memory experience/);
  });

  it('redacts API keys, Bearer tokens, and PostgreSQL credentials', () => {
    const raw =
      'Connected to postgresql://opsmemory:superSecret123@db:5432/app with Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456.sig123456 and key gsk_1234567890abcdef';
    const { sanitized, redactionCount } = redactSensitiveText(raw);

    expect(redactionCount).toBeGreaterThanOrEqual(3);
    expect(sanitized).not.toContain('superSecret123');
    expect(sanitized).not.toContain('gsk_1234567890abcdef');
    expect(sanitized).not.toContain('eyJhbGciOiJIUzI1NiJ9');

    const expResult = sanitizeExperience(
      createBaseExperience({
        diagnosticEvidence: ['Failed auth token=my_secret_token_99'],
      }),
    );
    expect(expResult.redactedFieldsCount).toBe(1);
    expect(expResult.sanitized.diagnosticEvidence[0]).not.toContain('my_secret_token_99');
  });

  it('constructs isolated bank IDs and strict scoping tags', () => {
    expect(buildTenantBankId('Acme Corp!')).toBe('opsmemory-tenant-acme-corp-');
    expect(
      buildMemoryTags({
        tenantId: 'acme',
        userId: 'alice',
        affectedService: 'Order-Service',
        verificationResult: MemoryVerificationResult.VERIFIED_SUCCESS,
      }),
    ).toEqual([
      'tenant:acme',
      'user:alice',
      'service:order-service',
      'verification:VERIFIED_SUCCESS',
    ]);
  });
});
