import { z } from 'zod';
import { AlertIngestionResult, Incident } from '@opsmemory/shared';
import { agentOrchestrator } from '../agents/orchestrator';
import { incidentRepository } from '../db/repositories/incident.repository';
import { monitoredServiceRepository } from '../db/repositories/monitored-service.repository';
import { normalizeGrafanaAlert } from '../utils/alert-normalizer';
import { logger } from '../utils/logger';

export const GrafanaAlertItemSchema = z
  .object({
    status: z.enum(['firing', 'resolved']),
    labels: z.record(z.string()).default({}),
    annotations: z.record(z.string()).default({}),
    startsAt: z.string().optional(),
    endsAt: z.string().optional(),
    fingerprint: z.string().optional(),
    generatorURL: z.string().optional(),
    valueString: z.string().optional(),
  })
  .passthrough();

export const GrafanaWebhookSchema = z
  .object({
    receiver: z.string().optional(),
    status: z.enum(['firing', 'resolved']).optional(),
    alerts: z.array(GrafanaAlertItemSchema).min(1, 'At least one alert item is required'),
    groupLabels: z.record(z.string()).optional(),
    commonLabels: z.record(z.string()).optional(),
    commonAnnotations: z.record(z.string()).optional(),
    externalURL: z.string().optional(),
    groupKey: z.string().optional(),
  })
  .passthrough();

export type GrafanaWebhookPayload = z.infer<typeof GrafanaWebhookSchema>;

export interface WebhookIngestionSummary {
  processedCount: number;
  createdCount: number;
  duplicateCount: number;
  resolvedCount: number;
  incidents: Incident[];
  results: AlertIngestionResult[];
}

export class WebhookService {
  constructor(
    private readonly onNewIncidentCreated: (incident: Incident) => void = (incident) => {
      if (process.env.NODE_ENV === 'test') {
        return;
      }
      void agentOrchestrator
        .investigateIncident({ incidentId: incident.id, triggerSource: 'AUTO' })
        .catch((err) => {
          logger.error('Background auto-investigation failed after webhook ingestion', {
            incidentId: incident.id,
            error: err,
          });
        });
    },
  ) {}

  async processGrafanaAlerts(
    payload: GrafanaWebhookPayload,
    deliveryId?: string,
  ): Promise<WebhookIngestionSummary> {
    const results: AlertIngestionResult[] = [];
    const incidentMap = new Map<string, Incident>();
    let createdCount = 0;
    let duplicateCount = 0;
    let resolvedCount = 0;

    logger.info('Received Grafana alert webhook batch', {
      alertCount: payload.alerts.length,
      receiver: payload.receiver,
      groupKey: payload.groupKey,
      deliveryId,
    });

    let knownServices: string[] | undefined;
    if (process.env.NODE_ENV !== 'test') {
      try {
        knownServices = await monitoredServiceRepository.listAllServiceNames();
      } catch {
        knownServices = undefined;
      }
    }

    for (const rawAlert of payload.alerts) {
      const normalized = normalizeGrafanaAlert(
        rawAlert,
        payload.commonLabels ?? {},
        payload.commonAnnotations ?? {},
        knownServices,
      );

      const ingestionResult = await incidentRepository.ingestNormalizedAlert(
        normalized,
        deliveryId,
      );

      if (ingestionResult.outcome === 'created') {
        createdCount += 1;
        if (ingestionResult.incident) {
          this.onNewIncidentCreated(ingestionResult.incident);
        }
      } else if (ingestionResult.outcome === 'duplicate') {
        duplicateCount += 1;
      } else if (ingestionResult.outcome === 'resolved') {
        resolvedCount += 1;
      }

      if (ingestionResult.incident) {
        incidentMap.set(ingestionResult.incident.id, ingestionResult.incident);
      }

      logger.info('Processed Grafana alert item', {
        outcome: ingestionResult.outcome,
        fingerprint: normalized.fingerprint,
        incidentId: ingestionResult.incident?.id,
        incidentCode: ingestionResult.incident?.incidentCode,
        alertName: normalized.alertName,
        serviceName: normalized.serviceName,
        severity: normalized.severity,
        status: ingestionResult.incident?.status,
        occurrenceCount: ingestionResult.incident?.occurrenceCount,
        deliveryId,
      });

      results.push(ingestionResult);
    }

    return {
      processedCount: results.length,
      createdCount,
      duplicateCount,
      resolvedCount,
      incidents: Array.from(incidentMap.values()),
      results,
    };
  }
}

export const webhookService = new WebhookService();
