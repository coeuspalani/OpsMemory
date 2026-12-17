import { NextFunction, Request, Response } from 'express';
import { GrafanaWebhookPayload, webhookService } from '../services/webhook.service';

export class WebhookController {
  handleGrafanaWebhook = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const payload = req.body as GrafanaWebhookPayload;
      const deliveryId = req.header('x-grafana-delivery-id') || req.header('x-request-id');
      const summary = await webhookService.processGrafanaAlerts(
        payload,
        deliveryId ?? undefined,
      );
      res.status(202).json({
        status: 'accepted',
        ...summary,
      });
    } catch (err) {
      next(err);
    }
  };
}

export const webhookController = new WebhookController();
