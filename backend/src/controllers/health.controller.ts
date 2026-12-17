import { NextFunction, Request, Response } from 'express';
import { healthService } from '../services/health.service';

export class HealthController {
  getHealth = async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const { healthy, payload } = await healthService.getOverallHealth();
      res.status(healthy ? 200 : 503).json(payload);
    } catch (err) {
      next(err);
    }
  };

  getLiveness = (_req: Request, res: Response, next: NextFunction): void => {
    try {
      const payload = healthService.getLiveness();
      res.status(200).json(payload);
    } catch (err) {
      next(err);
    }
  };

  getReadiness = async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const { ready, payload } = await healthService.getReadiness();
      res.status(ready ? 200 : 503).json(payload);
    } catch (err) {
      next(err);
    }
  };
}

export const healthController = new HealthController();
