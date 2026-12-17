-- OpsMemory Configurable Monitored Services Registry

CREATE TABLE IF NOT EXISTS monitored_services (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL DEFAULT 'default',
  service_name TEXT NOT NULL,
  display_name TEXT NOT NULL,
  environment TEXT NOT NULL DEFAULT 'production',
  base_url TEXT NOT NULL,
  health_path TEXT NOT NULL DEFAULT '/health',
  metrics_path TEXT NOT NULL DEFAULT '/metrics',
  scrape_target TEXT NOT NULL,
  scheme TEXT NOT NULL DEFAULT 'http' CHECK (scheme IN ('http', 'https')),
  probe_mode TEXT NOT NULL DEFAULT 'AUTO' CHECK (
    probe_mode IN ('AUTO', 'PROMETHEUS_AND_HTTP', 'HTTP_HEALTH_ONLY', 'PROMETHEUS_ONLY')
  ),
  loki_selector TEXT NOT NULL,
  thresholds JSONB NOT NULL DEFAULT '{}'::jsonb,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  auto_alert_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  is_built_in BOOLEAN NOT NULL DEFAULT FALSE,
  last_probe_status TEXT NOT NULL DEFAULT 'UNKNOWN' CHECK (
    last_probe_status IN ('UNKNOWN', 'HEALTHY', 'DEGRADED', 'UNREACHABLE')
  ),
  last_http_status INTEGER,
  last_latency_ms INTEGER,
  last_error TEXT,
  last_checked_at TIMESTAMPTZ,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, service_name)
);

CREATE INDEX IF NOT EXISTS idx_monitored_services_tenant_enabled
  ON monitored_services (tenant_id, enabled, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_monitored_services_service_name
  ON monitored_services (service_name);

-- Seed the 3 built-in simulation microservices for the default tenant idempotently
INSERT INTO monitored_services (
  tenant_id,
  service_name,
  display_name,
  environment,
  base_url,
  health_path,
  metrics_path,
  scrape_target,
  scheme,
  probe_mode,
  loki_selector,
  thresholds,
  enabled,
  auto_alert_enabled,
  is_built_in,
  notes
)
VALUES
  (
    'default',
    'user-service',
    'User Service',
    'simulation',
    'http://user-service:4101',
    '/health',
    '/metrics',
    'user-service:4101',
    'http',
    'PROMETHEUS_AND_HTTP',
    '{service="user-service"}',
    '{"errorRate5xxPercent":5,"p95LatencyMs":1000,"cpuPercent":75,"dbPoolPercent":85,"consecutiveFailures":2,"checkIntervalSeconds":30,"autoInvestigate":true}'::jsonb,
    TRUE,
    TRUE,
    TRUE,
    'Built-in sample identity & user profile microservice'
  ),
  (
    'default',
    'order-service',
    'Order Service',
    'simulation',
    'http://order-service:4102',
    '/health',
    '/metrics',
    'order-service:4102',
    'http',
    'PROMETHEUS_AND_HTTP',
    '{service="order-service"}',
    '{"errorRate5xxPercent":5,"p95LatencyMs":1000,"cpuPercent":75,"dbPoolPercent":85,"consecutiveFailures":2,"checkIntervalSeconds":30,"autoInvestigate":true}'::jsonb,
    TRUE,
    TRUE,
    TRUE,
    'Built-in sample checkout orchestrator calling user-service and payment-service'
  ),
  (
    'default',
    'payment-service',
    'Payment Service',
    'simulation',
    'http://payment-service:4103',
    '/health',
    '/metrics',
    'payment-service:4103',
    'http',
    'PROMETHEUS_AND_HTTP',
    '{service="payment-service"}',
    '{"errorRate5xxPercent":5,"p95LatencyMs":1000,"cpuPercent":75,"dbPoolPercent":85,"consecutiveFailures":2,"checkIntervalSeconds":30,"autoInvestigate":true}'::jsonb,
    TRUE,
    TRUE,
    TRUE,
    'Built-in sample payment processing microservice'
  )
ON CONFLICT (tenant_id, service_name) DO NOTHING;
