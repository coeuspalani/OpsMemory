import { NextFunction, Request, Response } from 'express';
import { SubmitFeedbackInput } from '@opsmemory/shared';
import { agentOrchestrator } from '../agents/orchestrator';
import { investigationRepository } from '../db/repositories/investigation.repository';
import { AppError } from '../utils/app-error';

export class InvestigationController {
  startInvestigation = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const incidentId = String(req.params.id);
      const body = (req.body ?? {}) as {
        tenantId?: string;
        triggerSource?: 'AUTO' | 'CHAT' | 'MANUAL';
        userId?: string;
        userQuestion?: string;
      };

      const result = await agentOrchestrator.investigateIncident({
        incidentId,
        tenantId: body.tenantId,
        triggerSource: body.triggerSource ?? 'MANUAL',
        userId: body.userId,
        userQuestion: body.userQuestion,
      });

      res.status(result.deduplicated ? 200 : 201).json(result);
    } catch (err) {
      next(err);
    }
  };

  listForIncident = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const incidentId = String(req.params.id);
      const investigations = await investigationRepository.listByIncidentId(incidentId);
      res.status(200).json({ incidentId, investigations });
    } catch (err) {
      next(err);
    }
  };

  getInvestigation = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const id = String(req.params.id);
      const investigation = await investigationRepository.findById(id);
      if (!investigation) {
        throw AppError.notFound(`Investigation ${id} not found`);
      }
      const timeline = await investigationRepository.getTimeline(id);
      const feedback = investigationRepository.listFeedbackByInvestigationId
        ? await investigationRepository.listFeedbackByInvestigationId(id)
        : [];
      res.status(200).json({ investigation, timeline, feedback });
    } catch (err) {
      next(err);
    }
  };

  resumeInvestigation = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const id = String(req.params.id);
      const body = (req.body ?? {}) as { userId?: string; userQuestion?: string };
      const result = await agentOrchestrator.resumeInvestigation(id, body);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  };

  submitFeedback = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const id = String(req.params.id);
      const body = req.body as SubmitFeedbackInput;
      const callerTenantId = req.header('x-tenant-id')?.trim();
      const callerUserId = req.header('x-user-id')?.trim();
      const result = await agentOrchestrator.submitFeedbackAndLearn(id, body, {
        callerTenantId,
        callerUserId,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  };
}

export const investigationController = new InvestigationController();
