export enum IncidentSeverity {
  SEV1 = 'SEV1',
  SEV2 = 'SEV2',
  SEV3 = 'SEV3',
  SEV4 = 'SEV4',
}

export enum IncidentStatus {
  OPEN = 'OPEN',
  INVESTIGATING = 'INVESTIGATING',
  ANALYSIS_COMPLETED = 'ANALYSIS_COMPLETED',
  AWAITING_ENGINEER_FEEDBACK = 'AWAITING_ENGINEER_FEEDBACK',
  RESOLVED = 'RESOLVED',
}

export enum IncidentSource {
  ALERTMANAGER = 'ALERTMANAGER',
  GRAFANA = 'GRAFANA',
  PROMETHEUS = 'PROMETHEUS',
  MANUAL = 'MANUAL',
  API = 'API',
}

export enum IncidentHistoryEventType {
  CREATED = 'CREATED',
  DUPLICATE_ALERT_RECEIVED = 'DUPLICATE_ALERT_RECEIVED',
  STATUS_CHANGED = 'STATUS_CHANGED',
  RESOLVED_BY_ALERT = 'RESOLVED_BY_ALERT',
  FEEDBACK_RECORDED = 'FEEDBACK_RECORDED',
  ROOT_CAUSE_CORRECTED = 'ROOT_CAUSE_CORRECTED',
}

export const INCIDENT_STATUS_TRANSITIONS: Record<IncidentStatus, readonly IncidentStatus[]> = {
  [IncidentStatus.OPEN]: [IncidentStatus.INVESTIGATING, IncidentStatus.RESOLVED],
  [IncidentStatus.INVESTIGATING]: [IncidentStatus.ANALYSIS_COMPLETED, IncidentStatus.RESOLVED],
  [IncidentStatus.ANALYSIS_COMPLETED]: [
    IncidentStatus.AWAITING_ENGINEER_FEEDBACK,
    IncidentStatus.RESOLVED,
  ],
  [IncidentStatus.AWAITING_ENGINEER_FEEDBACK]: [IncidentStatus.RESOLVED],
  [IncidentStatus.RESOLVED]: [IncidentStatus.OPEN],
};

export function canTransitionIncidentStatus(
  from: IncidentStatus,
  to: IncidentStatus,
): boolean {
  if (from === to) {
    return true;
  }
  return INCIDENT_STATUS_TRANSITIONS[from].includes(to);
}

export interface Incident {
  id: string;
  incidentCode: string;
  externalId: string | null;
  fingerprint: string;
  alertName: string;
  title: string;
  description: string;
  severity: IncidentSeverity;
  status: IncidentStatus;
  source: IncidentSource;
  serviceName: string;
  environment: string;
  labels: Record<string, string>;
  annotations: Record<string, string>;
  occurrenceCount: number;
  startedAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface IncidentHistoryEntry {
  id: string;
  incidentId: string;
  eventType: IncidentHistoryEventType;
  fromStatus: IncidentStatus | null;
  toStatus: IncidentStatus | null;
  message: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface NormalizedAlert {
  fingerprint: string;
  externalId: string;
  alertName: string;
  title: string;
  description: string;
  severity: IncidentSeverity;
  alertStatus: 'firing' | 'resolved';
  source: IncidentSource;
  serviceName: string;
  environment: string;
  labels: Record<string, string>;
  annotations: Record<string, string>;
  detectedAt: string;
  resolvedAt: string | null;
}

export interface AlertIngestionResult {
  outcome: 'created' | 'duplicate' | 'resolved' | 'ignored_resolved_without_active';
  fingerprint: string;
  incident: Incident | null;
}

export interface IncidentListFilter {
  status?: IncidentStatus;
  severity?: IncidentSeverity;
  serviceName?: string;
  environment?: string;
  limit?: number;
  offset?: number;
}
