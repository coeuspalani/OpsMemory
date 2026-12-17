#!/usr/bin/env bash
set -euo pipefail

# Inject or reset repeatable failure scenarios on OpsMemory simulation microservices.
# Usage:
#   ./scripts/inject-failure.sh <service> <fault_type> [duration_ms]
#   ./scripts/inject-failure.sh <service> reset
#
# Services: user-service | order-service | payment-service
# Fault types: cpu_spike | error_rate | db_exhaustion | latency | downstream_failure | unavailable

SERVICE="${1:-}"
ACTION="${2:-}"
DURATION_MS="${3:-60000}"

if [[ -z "$SERVICE" || -z "$ACTION" ]]; then
  echo "Usage: $0 <user-service|order-service|payment-service> <cpu_spike|error_rate|db_exhaustion|latency|downstream_failure|unavailable|reset> [duration_ms]"
  exit 1
fi

case "$SERVICE" in
  user-service) PORT=4101 ;;
  order-service) PORT=4102 ;;
  payment-service) PORT=4103 ;;
  *)
    echo "Unknown service: $SERVICE"
    exit 1
    ;;
esac

BASE_URL="http://localhost:${PORT}"

if [[ "$ACTION" == "reset" ]]; then
  echo "Resetting all faults on ${SERVICE} (${BASE_URL})..."
  curl -sf -X POST "${BASE_URL}/faults/reset" -H "Content-Type: application/json" -d '{}'
  echo ""
  exit 0
fi

echo "Injecting '${ACTION}' on ${SERVICE} (${BASE_URL}) for ${DURATION_MS}ms..."
curl -sf -X POST "${BASE_URL}/faults/inject" \
  -H "Content-Type: application/json" \
  -d "{\"type\":\"${ACTION}\",\"durationMs\":${DURATION_MS}}"
echo ""
