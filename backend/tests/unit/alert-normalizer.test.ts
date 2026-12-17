import { describe, expect, it } from 'vitest';
import { IncidentSeverity, IncidentSource } from '@opsmemory/shared';
import {
  classifyIncidentSeverity,
  generateAlertFingerprint,
  normalizeGrafanaAlert,
} from '../../src/utils/alert-normalizer';

describe('Alert Normalizer & Fingerprinting', () => {
  it('generates deterministic fingerprint independent of label key order', () => {
    const fpA = generateAlertFingerprint({
      alertName: 'HighCpuUtilization',
      serviceName: 'order-service',
      environment: 'simulation',
      labels: { b: '2', a: '1' },
    });
    const fpB = generateAlertFingerprint({
      alertName: 'HighCpuUtilization',
      serviceName: 'order-service',
      environment: 'simulation',
      labels: { a: '1', b: '2' },
    });

    expect(fpA).toBe(fpB);
    expect(fpA).toHaveLength(24);
  });

  it('preserves normalized Grafana fingerprint when supplied', () => {
    const fp = generateAlertFingerprint({
      providedFingerprint: '  AbC123Def  ',
      alertName: 'HighCpuUtilization',
      serviceName: 'order-service',
      environment: 'simulation',
      labels: {},
    });

    expect(fp).toBe('abc123def');
  });

  it('classifies severity labels accurately', () => {
    expect(classifyIncidentSeverity({ severity: 'critical' }, 'Any')).toBe(
      IncidentSeverity.SEV1,
    );
    expect(classifyIncidentSeverity({ severity: 'warning' }, 'Any')).toBe(
      IncidentSeverity.SEV2,
    );
    expect(classifyIncidentSeverity({ priority: 'P3' }, 'Any')).toBe(
      IncidentSeverity.SEV3,
    );
    expect(classifyIncidentSeverity({ severity: 'low' }, 'Any')).toBe(
      IncidentSeverity.SEV4,
    );
    expect(classifyIncidentSeverity({}, 'DatabaseConnectionExhaustion')).toBe(
      IncidentSeverity.SEV1,
    );
  });

  it('normalizes Grafana alert merging commonLabels and ignoring sentinel endsAt', () => {
    const normalized = normalizeGrafanaAlert(
      {
        status: 'firing',
        labels: { alertname: 'HighHttp5xxErrorRate', service: 'payment-service' },
        annotations: { summary: '5xx spike on payment-service' },
        startsAt: '2026-12-16T02:50:00Z',
        endsAt: '0001-01-01T00:00:00Z',
      },
      { environment: 'simulation', severity: 'SEV1' },
      { description: 'Error rate exceeded 5%' },
    );

    expect(normalized).toMatchObject({
      alertName: 'HighHttp5xxErrorRate',
      serviceName: 'payment-service',
      environment: 'simulation',
      severity: IncidentSeverity.SEV1,
      source: IncidentSource.GRAFANA,
      title: '5xx spike on payment-service',
      description: 'Error rate exceeded 5%',
      resolvedAt: null,
    });
    expect(normalized.detectedAt).toBe('2026-12-16T02:50:00.000Z');
  });
});
