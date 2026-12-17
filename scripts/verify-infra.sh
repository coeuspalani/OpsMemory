#!/usr/bin/env bash
set -euo pipefail

# Verify that all microservices, Prometheus metrics scraping, Loki log ingestion,
# Grafana provisioning, and OpsMemory backend webhook ingestion work end-to-end.

echo "=== 1. Checking Microservice Health & Prometheus Metrics Endpoints ==="
for svc_port in "user-service:4101" "order-service:4102" "payment-service:4103"; do
  name="${svc_port%%:*}"
  port="${svc_port##*:}"
  echo -n "Checking ${name} (/health)... "
  curl -sf "http://localhost:${port}/health" > /dev/null
  echo "OK"

  echo -n "Checking ${name} (/metrics)... "
  metrics_out=$(curl -sf "http://localhost:${port}/metrics")
  echo "$metrics_out" | grep -q "http_requests_total"
  echo "$metrics_out" | grep -q "process_cpu_utilization_percent"
  echo "$metrics_out" | grep -q "db_connection_utilization_ratio"
  echo "$metrics_out" | grep -q "service_availability"
  echo "OK"
done

echo "=== 2. Checking OpsMemory Backend Health ==="
curl -sf "http://localhost:4000/api/v1/health" | grep -q '"status":"ok"'
echo "Backend & PostgreSQL OK"

echo "=== 3. Checking Prometheus Scrape Targets ==="
targets_json=$(curl -sf "http://localhost:9090/api/v1/targets")
for svc in user-service order-service payment-service; do
  echo "$targets_json" | grep -q "\"job\":\"${svc}\"" || {
    echo "ERROR: Prometheus target ${svc} not found"
    exit 1
  }
done
echo "Prometheus targets registered OK"

echo "=== 4. Checking Prometheus Collected Metrics ==="
prom_query=$(curl -sf --get "http://localhost:9090/api/v1/query" --data-urlencode 'query=sum by (service) (http_requests_total)')
echo "$prom_query" | grep -q '"status":"success"'
echo "Prometheus metric query OK: $prom_query"

echo "=== 5. Checking Loki Log Ingestion ==="
loki_labels=$(curl -sf "http://localhost:3100/loki/api/v1/labels")
echo "$loki_labels" | grep -q '"status":"success"'
echo "Loki labels OK: $loki_labels"

loki_query=$(curl -sf --get "http://localhost:3100/loki/api/v1/query_range" \
  --data-urlencode 'query={service=~"user-service|order-service|payment-service"}' \
  --data-urlencode 'limit=5')
echo "$loki_query" | grep -q '"status":"success"'
echo "Loki log query OK"

echo "=== 6. Checking Grafana Health ==="
curl -sf "http://localhost:3001/api/health" | grep -q '"database":"ok"'
echo "Grafana OK"

echo "=== 7. Testing Failure Injection & Auto-Incident Detection Pipeline ==="
./scripts/inject-failure.sh payment-service error_rate 45000
echo "Waiting 35s for Prometheus scrape + Grafana alert rule evaluation + webhook delivery..."
sleep 35
incidents_json=$(curl -sf "http://localhost:4000/api/v1/incidents")
echo "Backend incidents: $incidents_json"
first_incident_id=$(echo "$incidents_json" | python3 -c "import sys, json; data = json.load(sys.stdin); print(data['incidents'][0]['id'] if data.get('incidents') else '')")
if [[ -n "$first_incident_id" ]]; then
  echo "=== 8. Running Central Agent Orchestrator on Incident ${first_incident_id} ==="
  curl -sf -X POST "http://localhost:4000/api/v1/incidents/${first_incident_id}/investigate" | head -c 1500
  echo ""
fi
./scripts/inject-failure.sh payment-service reset
echo "Verification complete!"
