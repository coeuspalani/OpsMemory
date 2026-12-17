import { randomUUID } from 'crypto';
import { NextFunction, Request, Response } from 'express';
import { IncidentListFilter, IncidentStatus } from '@opsmemory/shared';
import { diagnosticAgent } from '../agents/diagnostic.agent';
import { incidentService } from '../services/incident.service';

export class IncidentController {
  listIncidents = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const query = req.query as unknown as IncidentListFilter;
      const limit = query.limit ?? 50;
      const offset = query.offset ?? 0;
      const { incidents, total } = await incidentService.listIncidents({
        ...query,
        limit,
        offset,
      });

      res.status(200).json({
        incidents,
        pagination: {
          total,
          limit,
          offset,
        },
      });
    } catch (err) {
      next(err);
    }
  };

  getIncidentById = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const id = String(req.params.id);
      const { incident, history } = await incidentService.getIncidentWithHistory(id);
      res.status(200).json({ incident, history });
    } catch (err) {
      next(err);
    }
  };

  getIncidentHistory = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const id = String(req.params.id);
      const history = await incidentService.getIncidentHistory(id);
      res.status(200).json({ incidentId: id, history });
    } catch (err) {
      next(err);
    }
  };

  updateIncidentStatus = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const id = String(req.params.id);
      const { status, reason } = req.body as { status: IncidentStatus; reason?: string };
      const incident = await incidentService.transitionStatus(id, status, reason);
      res.status(200).json({ incident });
    } catch (err) {
      next(err);
    }
  };

  diagnoseIncident = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const id = String(req.params.id);
      const incident = await incidentService.getIncident(id);
      const investigationId = req.header('x-investigation-id') || randomUUID();
      const diagnostic = await diagnosticAgent.diagnoseFromIncidentRecord(
        incident,
        investigationId,
      );
      res.status(200).json({ diagnostic });
    } catch (err) {
      next(err);
    }
  };
}

export const incidentController = new IncidentController();
