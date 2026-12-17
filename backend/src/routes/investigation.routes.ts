import { Router } from 'express';
import { z } from 'zod';
import { FeedbackVerdict, RootCauseDecision } from '@opsmemory/shared';
import { investigationController } from '../controllers/investigation.controller';
import { validateRequest } from '../middleware/validate.middleware';

const InvestigationParamsSchema = z.object({
  id: z.string().uuid('Investigation ID must be a valid UUID'),
});

const ResumeInvestigationBodySchema = z
  .object({
    userId: z.string().trim().min(1).optional(),
    userQuestion: z.string().trim().min(1).optional(),
  })
  .optional();

const SubmitFeedbackBodySchema = z.object({
  tenantId: z.string().trim().min(1).optional(),
  verdict: z.nativeEnum(FeedbackVerdict),
  rootCauseDecision: z.nativeEnum(RootCauseDecision).optional(),
  verifiedSuccess: z.boolean(),
  verifiedRootCause: z.string().trim().max(1000).nullable().optional(),
  attemptedResolution: z.string().trim().max(1500).nullable().optional(),
  resolutionNotes: z.string().trim().min(1, 'resolutionNotes is required').max(1500),
  troubleshootingSteps: z.array(z.string().trim().min(1).max(500)).max(20).optional(),
  additionalObservations: z.array(z.string().trim().min(1).max(500)).max(20).optional(),
  submittedBy: z.string().trim().min(1, 'submittedBy is required').max(200),
});

export function createInvestigationRouter(): Router {
  const router = Router();

  router.get(
    '/:id',
    validateRequest({ params: InvestigationParamsSchema }),
    investigationController.getInvestigation,
  );
  router.post(
    '/:id/resume',
    validateRequest({
      params: InvestigationParamsSchema,
      body: ResumeInvestigationBodySchema,
    }),
    investigationController.resumeInvestigation,
  );
  router.post(
    '/:id/feedback',
    validateRequest({
      params: InvestigationParamsSchema,
      body: SubmitFeedbackBodySchema,
    }),
    investigationController.submitFeedback,
  );

  return router;
}
