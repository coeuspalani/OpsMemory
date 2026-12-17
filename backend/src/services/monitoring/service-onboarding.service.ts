import {
  MonitoredService,
  ServiceConnectionTestRequest,
  ServiceConnectionTestResult,
  ServiceOnboardingSnippets,
  ServiceProbeMode,
} from '@opsmemory/shared';
import {
  deriveUrlMetadata,
  normalizeEndpointPath,
} from '../../db/repositories/monitored-service.repository';

const OPSMEMORY_STANDARD_METRICS = [
  'http_requests_total',
  'http_errors_total',
  'http_request_duration_seconds',
  'process_cpu_utilization_percent',
  'db_connection_utilization_ratio',
  'service_availability',
];

interface EndpointProbeOutcome {
  reachable: boolean;
  statusCode: number | null;
  latencyMs: number | null;
  bodyText: string;
  error: string | null;
}

async function probeHttpText(
  url: string,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<EndpointProbeOutcome> {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      signal: controller.signal,
      headers: { Accept: 'application/json, text/plain;q=0.9, */*;q=0.8' },
    });
    const bodyText = await response.text();
    const latencyMs = Date.now() - startedAt;
    return {
      reachable: response.status >= 200 && response.status < 400,
      statusCode: response.status,
      latencyMs,
      bodyText,
      error: response.status >= 400 ? `HTTP ${response.status}` : null,
    };
  } catch (err) {
    return {
      reachable: false,
      statusCode: null,
      latencyMs: Date.now() - startedAt,
      bodyText: '',
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export function extractPrometheusMetricFamilies(prometheusText: string): string[] {
  const families = new Set<string>();
  for (const line of prometheusText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('# TYPE ')) {
      const parts = trimmed.split(/\s+/);
      if (parts[2]) {
        families.add(parts[2]);
      }
      continue;
    }
    if (trimmed.startsWith('#')) continue;
    const match = trimmed.match(/^([a-zA-Z_:][a-zA-Z0-9_:]*)/);
    if (match?.[1]) {
      families.add(match[1]);
    }
  }
  return Array.from(families).slice(0, 40);
}

function isLocalhostUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1';
  } catch {
    return false;
  }
}

function swapToHostDockerInternal(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  parsed.hostname = 'host.docker.internal';
  return parsed.toString().replace(/\/$/, '');
}

export class ServiceOnboardingService {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  async testConnection(
    input: ServiceConnectionTestRequest,
  ): Promise<ServiceConnectionTestResult> {
    const timeoutMs = input.timeoutMs ?? 5000;
    const healthPath = normalizeEndpointPath(input.healthPath, '/health');
    const metricsPath = normalizeEndpointPath(input.metricsPath, '/metrics');

    let resolvedMeta = deriveUrlMetadata(input.baseUrl);
    let resolvedBaseUrl = resolvedMeta.normalizedBaseUrl;
    const networkingHints: string[] = [];

    let healthProbe = await probeHttpText(
      `${resolvedBaseUrl}${healthPath}`,
      timeoutMs,
      this.fetchImpl,
    );
    let metricsProbe = await probeHttpText(
      `${resolvedBaseUrl}${metricsPath}`,
      timeoutMs,
      this.fetchImpl,
    );

    if (
      !healthProbe.reachable &&
      !metricsProbe.reachable &&
      isLocalhostUrl(resolvedBaseUrl)
    ) {
      const dockerHostUrl = swapToHostDockerInternal(resolvedBaseUrl);
      const retryHealth = await probeHttpText(
        `${dockerHostUrl}${healthPath}`,
        timeoutMs,
        this.fetchImpl,
      );
      const retryMetrics = await probeHttpText(
        `${dockerHostUrl}${metricsPath}`,
        timeoutMs,
        this.fetchImpl,
      );

      if (retryHealth.reachable || retryMetrics.reachable) {
        resolvedBaseUrl = dockerHostUrl;
        resolvedMeta = deriveUrlMetadata(dockerHostUrl);
        healthProbe = retryHealth;
        metricsProbe = retryMetrics;
        networkingHints.push(
          `Resolved "localhost" automatically to "${dockerHostUrl}" because OpsMemory runs inside Docker.`,
        );
      } else {
        networkingHints.push(
          'Your URL uses localhost/127.0.0.1. If OpsMemory runs in Docker and your app runs on the host machine, use "http://host.docker.internal:<PORT>" instead.',
        );
      }
    }

    const detectedMetricFamilies = metricsProbe.reachable
      ? extractPrometheusMetricFamilies(metricsProbe.bodyText)
      : [];

    const supportsOpsMemoryStandardMetrics = OPSMEMORY_STANDARD_METRICS.some((name) =>
      detectedMetricFamilies.some(
        (family) => family === name || family.startsWith(`${name}_`),
      ),
    );

    let recommendedProbeMode: ServiceProbeMode = 'AUTO';
    if (healthProbe.reachable && metricsProbe.reachable) {
      recommendedProbeMode = 'PROMETHEUS_AND_HTTP';
    } else if (healthProbe.reachable) {
      recommendedProbeMode = 'HTTP_HEALTH_ONLY';
      networkingHints.push(
        `No Prometheus metrics detected at ${metricsPath}. OpsMemory will monitor ${healthPath} automatically via built-in active HTTP probing and synthetic alerting.`,
      );
    } else if (metricsProbe.reachable) {
      recommendedProbeMode = 'PROMETHEUS_ONLY';
    } else {
      networkingHints.push(
        'Neither health nor metrics endpoint responded. Verify the app is running, listening on 0.0.0.0 (not only 127.0.0.1), and reachable from the opsmemory-net network or host.docker.internal.',
      );
    }

    if (metricsProbe.reachable && !supportsOpsMemoryStandardMetrics) {
      networkingHints.push(
        `Prometheus metrics endpoint succeeded (${detectedMetricFamilies.length} metric families found). For full Grafana SLO alerts, expose http_requests_total, http_errors_total, http_request_duration_seconds, and service_availability.`,
      );
    }

    return {
      testedAt: new Date().toISOString(),
      resolvedBaseUrl,
      healthUrl: `${resolvedBaseUrl}${healthPath}`,
      metricsUrl: `${resolvedBaseUrl}${metricsPath}`,
      reachableHealth: healthProbe.reachable,
      healthStatusCode: healthProbe.statusCode,
      healthLatencyMs: healthProbe.latencyMs,
      healthBodyPreview: healthProbe.bodyText
        ? healthProbe.bodyText.slice(0, 300)
        : null,
      healthError: healthProbe.error,
      reachableMetrics: metricsProbe.reachable,
      metricsStatusCode: metricsProbe.statusCode,
      detectedMetricFamilies,
      supportsOpsMemoryStandardMetrics,
      metricsError: metricsProbe.error,
      recommendedProbeMode,
      suggestedScrapeTarget: resolvedMeta.scrapeTarget,
      networkingHints,
    };
  }

  buildSnippets(service: MonitoredService): ServiceOnboardingSnippets {
    const svc = service.serviceName;
    const prometheusFileSdJson = JSON.stringify(
      [
        {
          targets: [service.scrapeTarget],
          labels: {
            service: svc,
            environment: service.environment,
            tenant_id: service.tenantId,
            opsmemory_metrics_path: service.metricsPath,
            opsmemory_scheme: service.scheme,
          },
        },
      ],
      null,
      2,
    );

    const dockerComposeLabelsYaml = `labels:
  opsmemory.logs: "true"
  opsmemory.service: "${svc}"
networks:
  - opsmemory-net`;

    const expressInstrumentationTs = `import express from 'express';
import client from 'prom-client';

const app = express();
const register = new client.Registry();
client.collectDefaultMetrics({ register });

const availability = new client.Gauge({
  name: 'service_availability',
  help: '1 if healthy, 0 if degraded',
  labelNames: ['service'],
  registers: [register],
});
availability.labels('${svc}').set(1);

app.get('${service.healthPath}', (_req, res) => {
  res.json({ status: 'ok', service: '${svc}' });
});

app.get('${service.metricsPath}', async (_req, res) => {
  res.set('Content-Type', register.contentType);
  res.end(await register.metrics());
});`;

    const pythonFastApiInstrumentationPy = `from fastapi import FastAPI, Response
from prometheus_client import Counter, Gauge, generate_latest, CONTENT_TYPE_LATEST

app = FastAPI()
AVAILABILITY = Gauge("service_availability", "Service health", ["service"])
AVAILABILITY.labels(service="${svc}").set(1)

@app.get("${service.healthPath}")
def health():
    return {"status": "ok", "service": "${svc}"}

@app.get("${service.metricsPath}")
def metrics():
    return Response(generate_latest(), media_type=CONTENT_TYPE_LATEST)`;

    const curlTestWebhookCommand = `curl -X POST http://localhost:4000/api/v1/webhooks/grafana \\
  -H "Content-Type: application/json" \\
  -d '{
    "status": "firing",
    "alerts": [{
      "status": "firing",
      "labels": {
        "alertname": "ServiceUnavailable",
        "service": "${svc}",
        "environment": "${service.environment}",
        "severity": "SEV1"
      },
      "annotations": {
        "summary": "Manual test alert for ${svc}",
        "description": "Verifying end-to-end OpsMemory detection and AI investigation."
      }
    }]
  }'`;

    return {
      serviceName: svc,
      prometheusFileSdJson,
      dockerComposeLabelsYaml,
      expressInstrumentationTs,
      pythonFastApiInstrumentationPy,
      curlTestWebhookCommand,
    };
  }
}

export const serviceOnboardingService = new ServiceOnboardingService();
