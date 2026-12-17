import { z } from 'zod';
import {
  IncidentMemoryExperience,
  MemoryCategory,
  MemoryVerificationResult,
} from '@opsmemory/shared';
import { AppError } from '../../utils/app-error';

const NON_HUMAN_VERIFIERS = new Set(['ai', 'llm', 'auto', 'automated', 'system', 'agent', 'bot']);

function isRawLogDump(text: string): boolean {
  const lineCount = text.split(/\r?\n/).length;
  return lineCount > 5 || text.length > 500;
}

const DistilledLineSchema = z
  .string()
  .trim()
  .min(1, 'Evidence or symptom entry cannot be empty')
  .refine((val) => !isRawLogDump(val), {
    message:
      'Raw log streams are not permitted in memory; provide concise distilled diagnostic evidence (<= 5 lines, <= 500 chars)',
  });

export const IncidentMemoryExperienceSchema = z
  .object({
    tenantId: z.string().trim().min(1, 'tenantId is required for memory isolation'),
    userId: z.string().trim().min(1).optional(),
    incidentId: z.string().trim().min(1, 'incidentId is required'),
    affectedService: z.string().trim().min(1, 'affectedService is required'),
    incidentCategory: z.nativeEnum(MemoryCategory),
    observedSymptoms: z.array(DistilledLineSchema).min(1).max(15),
    diagnosticEvidence: z.array(DistilledLineSchema).max(10).default([]),
    suspectedRootCause: z.string().trim().max(1000).nullable(),
    confirmedRootCause: z.string().trim().max(1000).nullable(),
    troubleshootingSteps: z.array(DistilledLineSchema).max(20).default([]),
    resolution: z.string().trim().max(1500).nullable(),
    verificationResult: z.nativeEnum(MemoryVerificationResult),
    verifiedBy: z.string().trim().min(1).nullable().optional(),
    timestamp: z.string().datetime({ message: 'timestamp must be a valid ISO-8601 datetime' }),
  })
  .superRefine((data, ctx) => {
    const isVerified =
      data.verificationResult === MemoryVerificationResult.VERIFIED_SUCCESS ||
      data.verificationResult === MemoryVerificationResult.VERIFIED_UNSUCCESSFUL;

    if (data.verificationResult === MemoryVerificationResult.UNVERIFIED_HYPOTHESIS) {
      if (data.confirmedRootCause !== null && data.confirmedRootCause.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['confirmedRootCause'],
          message:
            'confirmedRootCause must be null for UNVERIFIED_HYPOTHESIS; use suspectedRootCause until verified by an engineer',
        });
      }
    }

    if (isVerified) {
      const verifier = data.verifiedBy?.trim();
      if (!verifier) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['verifiedBy'],
          message: 'verifiedBy is required when storing a verified outcome',
        });
      } else if (NON_HUMAN_VERIFIERS.has(verifier.toLowerCase())) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['verifiedBy'],
          message:
            'LLM or automated agents cannot self-verify memory entries; engineer confirmation is required',
        });
      }
    }

    if (data.verificationResult === MemoryVerificationResult.VERIFIED_SUCCESS) {
      if (!data.confirmedRootCause || data.confirmedRootCause.trim().length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['confirmedRootCause'],
          message: 'confirmedRootCause is required for VERIFIED_SUCCESS memories',
        });
      }
      if (!data.resolution || data.resolution.trim().length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['resolution'],
          message: 'resolution is required for VERIFIED_SUCCESS memories',
        });
      }
    }

    if (data.verificationResult === MemoryVerificationResult.VERIFIED_UNSUCCESSFUL) {
      if (!data.resolution || data.resolution.trim().length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['resolution'],
          message: 'resolution describing the attempted action is required for VERIFIED_UNSUCCESSFUL memories',
        });
      }
    }
  });

export function validateIncidentExperience(
  input: IncidentMemoryExperience,
): IncidentMemoryExperience {
  const parsed = IncidentMemoryExperienceSchema.safeParse(input);
  if (!parsed.success) {
    throw AppError.validation(
      'Invalid incident memory experience',
      parsed.error.issues.map((issue) => ({
        field: issue.path.join('.') || undefined,
        message: issue.message,
        code: issue.code,
      })),
    );
  }
  return parsed.data;
}

export function buildTenantBankId(tenantId: string): string {
  const normalized = tenantId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-');
  if (!normalized) {
    throw AppError.validation('Invalid tenantId for Hindsight bank isolation');
  }
  return `opsmemory-tenant-${normalized}`;
}

export function buildMemoryTags(params: {
  tenantId: string;
  userId?: string;
  affectedService?: string;
  verificationResult?: MemoryVerificationResult;
}): string[] {
  const tags: string[] = [`tenant:${params.tenantId.trim()}`];
  if (params.userId?.trim()) {
    tags.push(`user:${params.userId.trim()}`);
  }
  if (params.affectedService?.trim()) {
    tags.push(`service:${params.affectedService.trim().toLowerCase()}`);
  }
  if (params.verificationResult) {
    tags.push(`verification:${params.verificationResult}`);
  }
  return tags;
}
