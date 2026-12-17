import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { getEnvConfig } from '../config/env';
import { investigationRepository } from '../db/repositories/investigation.repository';
import { validateRequest } from '../middleware/validate.middleware';
import { memoryService } from '../services/memory/memory.service';

const MemorySearchQuerySchema = z.object({
  q: z.string().trim().min(1).default('incident root cause resolution'),
  service: z.string().trim().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(30).default(20),
});

const MemoryReflectBodySchema = z.object({
  topic: z.string().trim().min(2).max(400),
  affectedService: z.string().trim().min(1).optional(),
});

export function createMemoryRouter(): Router {
  const router = Router();

  router.get(
    '/',
    validateRequest({ query: MemorySearchQuerySchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId =
          req.header('x-tenant-id')?.trim() || getEnvConfig().DEFAULT_TENANT_ID;
        const { q, service, limit } = req.query as unknown as {
          q: string;
          service?: string;
          limit: number;
        };

        const [recall, feedbackHistory] = await Promise.all([
          memoryService.recallRelevantMemories({
            tenantId,
            affectedService: service,
            userQuestion: q,
            limit,
            minScore: 0,
            includeUnsuccessful: true,
          }),
          investigationRepository.listVerifiedFeedback({
            serviceName: service,
            limit,
          }),
        ]);

        res.status(200).json({
          tenantId,
          recall,
          feedbackHistory,
        });
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/reflect',
    validateRequest({ body: MemoryReflectBodySchema }),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const tenantId =
          req.header('x-tenant-id')?.trim() || getEnvConfig().DEFAULT_TENANT_ID;
        const { topic, affectedService } = req.body as {
          topic: string;
          affectedService?: string;
        };

        const reflection = await memoryService.reflectOnPatterns({
          tenantId,
          affectedService,
          topic,
          includeFacts: true,
        });

        res.status(200).json({ tenantId, reflection });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
