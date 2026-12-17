import { Router } from 'express';
import { createConversationRouter } from './conversation.routes';
import { createDiagnosticsRouter } from './diagnostics.routes';
import { createHealthRouter } from './health.routes';
import { createIncidentRouter } from './incident.routes';
import { createInvestigationRouter } from './investigation.routes';
import { createMemoryRouter } from './memory.routes';
import { createServiceRouter } from './service.routes';
import { createWebhookRouter } from './webhook.routes';

export function createApiRouter(): Router {
  const router = Router();

  router.use('/health', createHealthRouter());
  router.use('/webhooks', createWebhookRouter());
  router.use('/incidents', createIncidentRouter());
  router.use('/investigations', createInvestigationRouter());
  router.use('/conversations', createConversationRouter());
  router.use('/memories', createMemoryRouter());
  router.use('/diagnostics', createDiagnosticsRouter());
  router.use('/services', createServiceRouter());

  return router;
}
