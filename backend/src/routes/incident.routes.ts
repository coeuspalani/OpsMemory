import { Router } from 'express';
import { z } from 'zod';
import { IncidentSeverity, IncidentStatus } from '@opsmemory/shared';
import { incidentController } from '../controllers/incident.controller';
import { investigationController } from '../controllers/investigation.controller';
import { validateRequest } from '../middleware/validate.middleware';

const IncidentParamsSchema = z.object({
  id: z.string().uuid('Incident ID must be a valid UUID'),
});

const ListIncidentsQuerySchema = z.object({
  status: z.nativeEnum(IncidentStatus).optional(),
  severity: z.nativeEnum(IncidentSeverity).optional(),
  serviceName: z.string().trim().min(1).optional(),
  environment: z.string().trim().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

const UpdateIncidentStatusSchema = z.object({
  status: z.nativeEnum(IncidentStatus),
  reason: z.string().trim().min(1).max(500).optional(),
});

const StartInvestigationBodySchema = z
  .object({
    tenantId: z.string().trim().min(1).optional(),
    triggerSource: z.enum(['AUTO', 'CHAT', 'MANUAL']).optional(),
    userId: z.string().trim().min(1).optional(),
    userQuestion: z.string().trim().min(1).optional(),
  })
  .optional();

export function createIncidentRouter(): Router {
  const router = Router();

  router.get(
    '/',
    validateRequest({ query: ListIncidentsQuerySchema }),
    incidentController.listIncidents,
  );
  router.get(
    '/:id',
    validateRequest({ params: IncidentParamsSchema }),
    incidentController.getIncidentById,
  );
  router.get(
    '/:id/history',
    validateRequest({ params: IncidentParamsSchema }),
    incidentController.getIncidentHistory,
  );
  router.patch(
    '/:id/status',
    validateRequest({
      params: IncidentParamsSchema,
      body: UpdateIncidentStatusSchema,
    }),
    incidentController.updateIncidentStatus,
  );
  router.post(
    '/:id/diagnose',
    validateRequest({ params: IncidentParamsSchema }),
    incidentController.diagnoseIncident,
  );
  router.post(
    '/:id/investigate',
    validateRequest({
      params: IncidentParamsSchema,
      body: StartInvestigationBodySchema,
    }),
    investigationController.startInvestigation,
  );
  router.get(
    '/:id/investigations',
    validateRequest({ params: IncidentParamsSchema }),
    investigationController.listForIncident,
  );

  return router;
}
