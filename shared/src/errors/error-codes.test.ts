import { describe, expect, it } from 'vitest';
import {
  canTransitionIncidentStatus,
  ErrorCode,
  IncidentSeverity,
  IncidentStatus,
} from '../index';

describe('Shared domain contracts', () => {
  it('defines centralized error codes', () => {
    expect(ErrorCode.VALIDATION_ERROR).toBe('VALIDATION_ERROR');
    expect(ErrorCode.DATABASE_ERROR).toBe('DATABASE_ERROR');
    expect(ErrorCode.TIMEOUT_ERROR).toBe('TIMEOUT_ERROR');
  });

  it('defines incident severity and lifecycle status transitions', () => {
    expect(IncidentSeverity.SEV1).toBe('SEV1');
    expect(
      canTransitionIncidentStatus(IncidentStatus.OPEN, IncidentStatus.INVESTIGATING),
    ).toBe(true);
    expect(
      canTransitionIncidentStatus(
        IncidentStatus.INVESTIGATING,
        IncidentStatus.ANALYSIS_COMPLETED,
      ),
    ).toBe(true);
    expect(
      canTransitionIncidentStatus(
        IncidentStatus.ANALYSIS_COMPLETED,
        IncidentStatus.AWAITING_ENGINEER_FEEDBACK,
      ),
    ).toBe(true);
    expect(
      canTransitionIncidentStatus(
        IncidentStatus.AWAITING_ENGINEER_FEEDBACK,
        IncidentStatus.RESOLVED,
      ),
    ).toBe(true);
    expect(
      canTransitionIncidentStatus(
        IncidentStatus.OPEN,
        IncidentStatus.AWAITING_ENGINEER_FEEDBACK,
      ),
    ).toBe(false);
  });
});
