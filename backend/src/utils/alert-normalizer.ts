import { createHash, randomBytes, randomUUID } from 'crypto';
import {
  IncidentSeverity,
  IncidentSource,
  NormalizedAlert,
} from '@opsmemory/shared';

export interface RawGrafanaAlert {
  status: 'firing' | 'resolved';
  labels: Record<string, string>;
  annotations: Record<string, string>;
  startsAt?: string;
  endsAt?: string;
  fingerprint?: string;
  generatorURL?: string;
  valueString?: string;
}

export function generateIncidentId(): string {
  return randomUUID();
}

export function generateIncidentCode(isoTimestamp: string): string {
  const datePart = isoTimestamp.slice(0, 10).replace(/-/g, '');
  const suffix = randomBytes(3).toString('hex').toUpperCase();
  return `INC-${datePart}-${suffix}`;
}

/**
 * Generates a stable alert fingerprint. Preserves Grafana's fingerprint when supplied;
 * otherwise computes a deterministic SHA-256 hash over alert name, service, environment,
 * and sorted labels so repeated alerts collapse reliably.
 */
export function generateAlertFingerprint(input: {
  providedFingerprint?: string;
  alertName: string;
  serviceName: string;
  environment: string;
  labels: Record<string, string>;
}): string {
  const trimmed = input.providedFingerprint?.trim();
  if (trimmed && trimmed.length > 0) {
    return trimmed.toLowerCase();
  }

  const sortedLabels = Object.keys(input.labels)
    .sort()
    .reduce<Record<string, string>>((acc, key) => {
      const value = input.labels[key];
      if (value !== undefined) {
        acc[key] = value;
      }
      return acc;
    }, {});

  const canonical = JSON.stringify({
    alertName: input.alertName,
    serviceName: input.serviceName,
    environment: input.environment,
    labels: sortedLabels,
  });

  return createHash('sha256').update(canonical).digest('hex').slice(0, 24);
}

/**
 * Normalizes Grafana / Alertmanager severity labels into OpsMemory SEV1..SEV4 tiers.
 */
export function classifyIncidentSeverity(
  labels: Record<string, string>,
  alertName: string,
): IncidentSeverity {
  const raw = (labels.severity || labels.priority || '').trim().toUpperCase();

  if (raw === 'SEV1' || raw === 'CRITICAL' || raw === 'P1' || raw === 'PAGE') {
    return IncidentSeverity.SEV1;
  }
  if (raw === 'SEV2' || raw === 'HIGH' || raw === 'ERROR' || raw === 'WARNING' || raw === 'P2') {
    return IncidentSeverity.SEV2;
  }
  if (raw === 'SEV3' || raw === 'MEDIUM' || raw === 'P3') {
    return IncidentSeverity.SEV3;
  }
  if (raw === 'SEV4' || raw === 'LOW' || raw === 'INFO' || raw === 'P4') {
    return IncidentSeverity.SEV4;
  }

  const lowerName = alertName.toLowerCase();
  if (lowerName.includes('unavailable') || lowerName.includes('exhaustion') || lowerName.includes('5xx')) {
    return IncidentSeverity.SEV1;
  }
  return IncidentSeverity.SEV2;
}

export function normalizeIsoTimestamp(raw?: string): string | null {
  if (!raw || raw.startsWith('0001-01-01')) {
    return null;
  }
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

function cleanServiceCandidate(value?: string): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === '[no value]' || lower === 'no value' || lower === 'null' || lower === 'undefined') {
    return null;
  }
  return trimmed;
}

const BUILTIN_SERVICES = [
  'payment-service',
  'order-service',
  'user-service',
  'opsmemory-backend',
];

function inferKnownServiceFromText(
  text: string,
  knownServices: string[] = BUILTIN_SERVICES,
): string | null {
  const candidates = Array.from(new Set([...knownServices, ...BUILTIN_SERVICES]));
  const lower = text.toLowerCase();
  for (const svc of candidates) {
    const escaped = svc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`\\b${escaped}\\b`, 'i');
    if (regex.test(lower)) {
      return svc.toLowerCase();
    }
  }
  return null;
}

export function normalizeGrafanaAlert(
  alert: RawGrafanaAlert,
  commonLabels: Record<string, string> = {},
  commonAnnotations: Record<string, string> = {},
  knownServices?: string[],
): NormalizedAlert {
  const labels: Record<string, string> = {
    ...commonLabels,
    ...alert.labels,
  };
  const annotations: Record<string, string> = {
    ...commonAnnotations,
    ...alert.annotations,
  };

  const alertName = labels.alertname?.trim() || 'GrafanaAlert';
  const rawSummary = annotations.summary?.trim() || '';
  const rawDescription = annotations.description?.trim() || '';
  const serviceName =
    cleanServiceCandidate(labels.service) ||
    cleanServiceCandidate(labels.service_name) ||
    cleanServiceCandidate(labels.app) ||
    cleanServiceCandidate(labels.container) ||
    cleanServiceCandidate(labels.exported_service) ||
    cleanServiceCandidate(labels.job) ||
    inferKnownServiceFromText(
      `${rawSummary} ${rawDescription} ${alert.generatorURL ?? ''}`,
      knownServices,
    ) ||
    'unknown-service';
  const environment = labels.environment?.trim() || 'simulation';
  const severity = classifyIncidentSeverity(labels, alertName);

  const detectedAt = normalizeIsoTimestamp(alert.startsAt) ?? new Date().toISOString();
  const resolvedAt =
    alert.status === 'resolved'
      ? normalizeIsoTimestamp(alert.endsAt) ?? new Date().toISOString()
      : null;

  const fingerprint = generateAlertFingerprint({
    providedFingerprint: alert.fingerprint,
    alertName,
    serviceName,
    environment,
    labels,
  });

  const cleanedSummary = rawSummary.replace(/\[no value\]/gi, serviceName);
  const title = cleanedSummary || `[${severity}] ${alertName} on ${serviceName}`;
  const cleanedDescription = rawDescription.replace(/\[no value\]/gi, serviceName);
  const description =
    cleanedDescription ||
    alert.valueString?.trim() ||
    `Alert ${alertName} (${alert.status}) triggered for service ${serviceName}.`;

  return {
    fingerprint,
    externalId: `grafana:${fingerprint}:${detectedAt}`,
    alertName,
    title,
    description,
    severity,
    alertStatus: alert.status,
    source: IncidentSource.GRAFANA,
    serviceName,
    environment,
    labels,
    annotations,
    detectedAt,
    resolvedAt,
  };
}
