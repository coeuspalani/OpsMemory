import { Router } from 'express';
import { webhookController } from '../controllers/webhook.controller';
import { validateRequest } from '../middleware/validate.middleware';
import { GrafanaWebhookSchema } from '../services/webhook.service';

export function createWebhookRouter(): Router {
  const router = Router();

  router.post(
    '/grafana',
    validateRequest({ body: GrafanaWebhookSchema }),
    webhookController.handleGrafanaWebhook,
  );

  return router;
}
