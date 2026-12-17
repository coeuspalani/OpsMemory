import { describe, expect, it } from 'vitest';
import { MemoryCategory, MemoryVerificationResult } from '@opsmemory/shared';
import { evaluateChatMemoryRetention } from '../../src/services/chat/chat-memory-policy';

describe('Chat Memory Retention Policy', () => {
  it('excludes casual chat and pure questions from permanent Hindsight retention', () => {
    const samples = [
      'Hi there!',
      'Thanks for the help',
      'Why did the Payment Service fail?',
      'Is the Order Service healthy right now?',
      'Show me the relevant errors for that incident.',
    ];

    for (const message of samples) {
      const decision = evaluateChatMemoryRetention({
        message,
        tenantId: 'acme',
        userId: 'alice',
        activeService: 'payment-service',
      });
      expect(decision.shouldRetain).toBe(false);
    }
  });

  it('retains explicit verified engineering fix with provenance', () => {
    const decision = evaluateChatMemoryRetention({
      message:
        'Remember that the Payment Service connection leak was fixed by closing database connections in the transaction handler.',
      tenantId: 'acme',
      userId: 'alice@acme.io',
      activeIncidentId: 'inc-pay-1',
    });

    expect(decision.shouldRetain).toBe(true);
    expect(decision.experience).toMatchObject({
      tenantId: 'acme',
      userId: 'alice@acme.io',
      incidentId: 'inc-pay-1',
      affectedService: 'payment-service',
      incidentCategory: MemoryCategory.DATABASE,
      verificationResult: MemoryVerificationResult.VERIFIED_SUCCESS,
      verifiedBy: 'alice@acme.io',
    });
  });

  it('marks tentative engineering notes as UNVERIFIED_HYPOTHESIS', () => {
    const decision = evaluateChatMemoryRetention({
      message:
        'Note that we suspect Order Service latency might be caused by DNS resolver retries.',
      tenantId: 'acme',
      userId: 'bob@acme.io',
    });

    expect(decision.shouldRetain).toBe(true);
    expect(decision.experience?.verificationResult).toBe(
      MemoryVerificationResult.UNVERIFIED_HYPOTHESIS,
    );
    expect(decision.experience?.confirmedRootCause).toBeNull();
  });

  it('marks confirmed failed attempts as VERIFIED_UNSUCCESSFUL', () => {
    const decision = evaluateChatMemoryRetention({
      message:
        'Remember that restarting pods did not fix the Payment Service database pool exhaustion.',
      tenantId: 'acme',
      userId: 'bob@acme.io',
    });

    expect(decision.shouldRetain).toBe(true);
    expect(decision.experience?.verificationResult).toBe(
      MemoryVerificationResult.VERIFIED_UNSUCCESSFUL,
    );
  });
});
