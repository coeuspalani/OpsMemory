import {
  Incident,
  IncidentHistoryEntry,
  IncidentListFilter,
  IncidentStatus,
} from '@opsmemory/shared';
import { incidentRepository } from '../db/repositories/incident.repository';
import { AppError } from '../utils/app-error';
import { logger } from '../utils/logger';

export class IncidentService {
  async listIncidents(
    filter: IncidentListFilter = {},
  ): Promise<{ incidents: Incident[]; total: number }> {
    return incidentRepository.list(filter);
  }

  async getIncident(id: string): Promise<Incident> {
    const incident = await incidentRepository.findById(id);
    if (!incident) {
      throw AppError.notFound(`Incident ${id} not found`);
    }
    return incident;
  }

  async getIncidentWithHistory(
    id: string,
  ): Promise<{ incident: Incident; history: IncidentHistoryEntry[] }> {
    const incident = await this.getIncident(id);
    const history = await incidentRepository.getHistory(id);
    return { incident, history };
  }

  async getIncidentHistory(id: string): Promise<IncidentHistoryEntry[]> {
    await this.getIncident(id);
    return incidentRepository.getHistory(id);
  }

  async transitionStatus(
    id: string,
    targetStatus: IncidentStatus,
    reason?: string,
  ): Promise<Incident> {
    const updated = await incidentRepository.updateStatus(id, targetStatus, reason);
    logger.info('Incident status updated', {
      incidentId: updated.id,
      incidentCode: updated.incidentCode,
      status: updated.status,
      reason,
    });
    return updated;
  }
}

export const incidentService = new IncidentService();
