import { createHash } from 'crypto';
import {
  IncidentMemoryExperience,
  RetainMemoryResult,
} from '@opsmemory/shared';
import {
  HindsightIntegrationClient,
  hindsightClient,
} from '../../integrations/hindsight/hindsight.client';
import { logger } from '../../utils/logger';
import { sanitizeExperience } from './memory-sanitizer';
import {
  buildMemoryTags,
  buildTenantBankId,
  validateIncidentExperience,
} from './memory-validator';

function formatExperienceNarrative(exp: IncidentMemoryExperience): string {
  const sections: string[] = [
    `Incident ${exp.incidentId} on service "${exp.affectedService}" (Category: ${exp.incidentCategory})`,
    `Occurred At: ${exp.timestamp}`,
    `Verification Status: ${exp.verificationResult}${exp.verifiedBy ? ` (Verified by: ${exp.verifiedBy})` : ''}`,
    `Observed Symptoms: ${exp.observedSymptoms.join('; ')}`,
  ];

  if (exp.diagnosticEvidence.length > 0) {
    sections.push(`Distilled Diagnostic Evidence: ${exp.diagnosticEvidence.join('; ')}`);
  }
  if (exp.suspectedRootCause) {
    sections.push(`Suspected Root Cause (Unconfirmed): ${exp.suspectedRootCause}`);
  }
  if (exp.confirmedRootCause) {
    sections.push(`Confirmed Root Cause: ${exp.confirmedRootCause}`);
  }
  if (exp.troubleshootingSteps.length > 0) {
    sections.push(`Troubleshooting Steps: ${exp.troubleshootingSteps.join(' -> ')}`);
  }
  if (exp.resolution) {
    const label =
      exp.verificationResult === 'VERIFIED_UNSUCCESSFUL'
        ? 'Attempted Resolution (UNSUCCESSFUL - DO NOT RECOMMEND AS FIX)'
        : 'Resolution';
    sections.push(`${label}: ${exp.resolution}`);
  }

  return sections.join('\n');
}

export class MemoryRetentionService {
  constructor(private readonly client: HindsightIntegrationClient = hindsightClient) {}

  async retainIncidentExperience(
    experience: IncidentMemoryExperience,
  ): Promise<RetainMemoryResult> {
    const validated = validateIncidentExperience(experience);
    const { sanitized, redactedFieldsCount } = sanitizeExperience(validated);

    const bankId = buildTenantBankId(sanitized.tenantId);
    const tags = buildMemoryTags({
      tenantId: sanitized.tenantId,
      userId: sanitized.userId,
      affectedService: sanitized.affectedService,
      verificationResult: sanitized.verificationResult,
    });

    const metadata: Record<string, string> = {
      tenantId: sanitized.tenantId,
      incidentId: sanitized.incidentId,
      affectedService: sanitized.affectedService,
      incidentCategory: sanitized.incidentCategory,
      verificationResult: sanitized.verificationResult,
      timestamp: sanitized.timestamp,
    };

    if (sanitized.userId) metadata.userId = sanitized.userId;
    if (sanitized.suspectedRootCause) metadata.suspectedRootCause = sanitized.suspectedRootCause;
    if (sanitized.confirmedRootCause) metadata.confirmedRootCause = sanitized.confirmedRootCause;
    if (sanitized.resolution) metadata.resolution = sanitized.resolution;
    if (sanitized.verifiedBy) metadata.verifiedBy = sanitized.verifiedBy;

    const narrative = formatExperienceNarrative(sanitized);

    if (!this.client.isConfigured()) {
      logger.warn('Skipping Hindsight memory retention because HINDSIGHT_API_URL is not configured', {
        incidentId: sanitized.incidentId,
        bankId,
      });
      return {
        retained: false,
        bankId,
        degraded: true,
        degradedReason: 'Hindsight service is not configured',
        redactedFieldsCount,
      };
    }

    try {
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

      logger.info('Retained distilled incident experience in Hindsight', {
        incidentId: sanitized.incidentId,
        affectedService: sanitized.affectedService,
        verificationResult: sanitized.verificationResult,
        bankId,
        redactedFieldsCount,
      });

      return {
        retained: true,
        bankId,
        degraded: false,
        redactedFieldsCount,
      };
    } catch (err) {
      logger.error('Failed to retain incident experience due to Hindsight unavailability', {
        incidentId: sanitized.incidentId,
        bankId,
        error: err,
      });
      return {
        retained: false,
        bankId,
        degraded: true,
        degradedReason: err instanceof Error ? err.message : 'Hindsight unavailable',
        redactedFieldsCount,
      };
    }
  }
}

export const memoryRetentionService = new MemoryRetentionService();
