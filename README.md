# OpsMemory

AI-powered Incident Intelligence Platform for Site Reliability Engineering teams.

## Architecture Overview

- **Frontend (`frontend/`)**: Next.js + TypeScript + Tailwind CSS SRE dashboard shell (`http://localhost:3000`).
- **Backend (`backend/`)**: Modular monolithic Node.js + TypeScript API (`http://localhost:4000`) with PostgreSQL persistence and Grafana alert webhook ingestion (`POST /api/v1/webhooks/grafana`).
- **Sample Microservices (`services/`)**:
  - `user-service` (`http://localhost:4101`)
  - `order-service` (`http://localhost:4102`) — communicates with `user-service` and `payment-service`
  - `payment-service` (`http://localhost:4103`)
  - `traffic-generator` — generates continuous realistic traffic
- **Observability Stack (`infra/`)**:
  - **Prometheus** (`http://localhost:9090`) — scrapes microservice metrics
  - **Loki** (`http://localhost:3100`) + **Promtail** — collects structured JSON logs from Docker containers
  - **Grafana** (`http://localhost:3001`, default `admin` / `admin`) — provisioned dashboards, alert rules, and webhook notifications to OpsMemory backend

## Quick Start (Full Simulation & Monitoring Stack)

1. **Create `.env` from template:**
   ```bash
   cp .env.example .env
   ```

2. **Start the entire environment with Docker Compose:**
   ```bash
   docker compose up -d --build
   ```

3. **Verify microservices, Prometheus metrics, Loki logs, and Grafana alerting:**
   ```bash
   chmod +x scripts/inject-failure.sh scripts/verify-infra.sh
   ./scripts/verify-infra.sh
   ```

## Failure Scenario Injection

Inject repeatable failures manually against any microservice (`user-service`, `order-service`, `payment-service`):

```bash
# High CPU utilization
./scripts/inject-failure.sh order-service cpu_spike 60000

# Increased HTTP 500 errors
./scripts/inject-failure.sh payment-service error_rate 60000

# Database connection exhaustion
./scripts/inject-failure.sh user-service db_exhaustion 60000

# Slow response times (latency)
./scripts/inject-failure.sh payment-service latency 60000

# Downstream service failure (from order-service)
./scripts/inject-failure.sh order-service downstream_failure 60000

# Reset all active faults on a service
./scripts/inject-failure.sh payment-service reset
```

To also allow occasional organic faults, set `NATURAL_CHAOS_ENABLED=true` in `.env`.

## Local Development & Type Checks

```bash
npm install
npm run typecheck
npm test
```
