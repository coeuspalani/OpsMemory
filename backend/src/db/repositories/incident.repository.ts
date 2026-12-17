import { PoolClient } from 'pg';
import {
  AlertIngestionResult,
  canTransitionIncidentStatus,
  Incident,
  IncidentHistoryEntry,
  IncidentHistoryEventType,
  IncidentListFilter,
  IncidentSeverity,
  IncidentSource,
  IncidentStatus,
  NormalizedAlert,
} from '@opsmemory/shared';
import { generateIncidentCode, generateIncidentId } from '../../utils/alert-normalizer';
import { AppError } from '../../utils/app-error';
import { logger } from '../../utils/logger';
import { withRetry } from '../../utils/resilience';
import { queryDatabase, withDatabaseClient } from '../pool';

interface IncidentRow {
  id: string;
  incident_code: string;
  external_id: string | null;
  fingerprint: string;
  alert_name: string;
  title: string;
  description: string;
  severity: IncidentSeverity;
  status: IncidentStatus;
  source: IncidentSource;
  service_name: string;
  environment: string;
  labels: Record<string, string>;
  annotations: Record<string, string>;
  occurrence_count: number;
  started_at: Date;
  last_seen_at: Date;
  resolved_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface IncidentHistoryRow {
  id: string;
  incident_id: string;
  event_type: IncidentHistoryEventType;
  from_status: IncidentStatus | null;
  to_status: IncidentStatus | null;
  message: string;
  metadata: Record<string, unknown>;
  created_at: Date;
}

function mapIncidentRow(row: IncidentRow): Incident {
  return {
    id: row.id,
    incidentCode: row.incident_code,
    externalId: row.external_id,
    fingerprint: row.fingerprint,
    alertName: row.alert_name,
    title: row.title,
    description: row.description,
    severity: row.severity,
    status: row.status,
    source: row.source,
    serviceName: row.service_name,
    environment: row.environment,
    labels: row.labels ?? {},
    annotations: row.annotations ?? {},
    occurrenceCount: row.occurrence_count,
    startedAt: row.started_at.toISOString(),
    lastSeenAt: row.last_seen_at.toISOString(),
    resolvedAt: row.resolved_at ? row.resolved_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function mapHistoryRow(row: IncidentHistoryRow): IncidentHistoryEntry {
  return {
    id: row.id,
    incidentId: row.incident_id,
    eventType: row.event_type,
    fromStatus: row.from_status,
    toStatus: row.to_status,
    message: row.message,
    metadata: row.metadata ?? {},
    createdAt: row.created_at.toISOString(),
  };
}

function isRetryablePgError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const pgErr = err as { code?: string };
  // 23505 = unique_violation (concurrent duplicate webhook race),
  // 40001 = serialization_failure, 40P01 = deadlock_detected, 57P01 = admin_shutdown
  return (
    pgErr.code === '23505' ||
    pgErr.code === '40001' ||
    pgErr.code === '40P01' ||
    pgErr.code === '57P01'
  );
}

async function runInTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  return withRetry(
    () =>
      withDatabaseClient(async (client) => {
        await client.query('BEGIN');
        try {
          const result = await fn(client);
          await client.query('COMMIT');
          return result;
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        }
      }),
    {
      maxAttempts: 3,
      baseDelayMs: 50,
      operationName: 'postgres.incident.transaction',
      shouldRetry: isRetryablePgError,
    },
  );
}

export class IncidentRepository {
  async ingestNormalizedAlert(
    alert: NormalizedAlert,
    deliveryId?: string,
  ): Promise<AlertIngestionResult> {
    try {
      return await runInTransaction(async (client) => {
        const activeResult = await client.query<IncidentRow>(
          `SELECT * FROM incidents WHERE fingerprint = $1 AND status <> 'RESOLVED' FOR UPDATE`,
          [alert.fingerprint],
        );
        const existingActive = activeResult.rows[0];

        if (alert.alertStatus === 'resolved') {
          if (!existingActive) {
            return {
              outcome: 'ignored_resolved_without_active',
              fingerprint: alert.fingerprint,
              incident: null,
            };
          }

          const resolvedAt = alert.resolvedAt ?? new Date().toISOString();
          const updated = await client.query<IncidentRow>(
            `
              UPDATE incidents
              SET
                status = 'RESOLVED',
                resolved_at = $2::timestamptz,
                last_seen_at = NOW(),
                labels = $3::jsonb,
                annotations = $4::jsonb
              WHERE id = $1
              RETURNING *;
            `,
            [
              existingActive.id,
              resolvedAt,
              JSON.stringify(alert.labels),
              JSON.stringify(alert.annotations),
            ],
          );

          const resolvedRow = updated.rows[0];
          if (!resolvedRow) {
            throw AppError.database('Failed to update resolved incident');
          }

          await client.query(
            `
              INSERT INTO incident_history (
                incident_id, event_type, from_status, to_status, message, metadata
              )
              VALUES ($1, $2, $3, $4, $5, $6::jsonb);
            `,
            [
              resolvedRow.id,
              IncidentHistoryEventType.RESOLVED_BY_ALERT,
              existingActive.status,
              IncidentStatus.RESOLVED,
              `Incident automatically resolved by Grafana alert "${alert.alertName}"`,
              JSON.stringify({ fingerprint: alert.fingerprint, deliveryId }),
            ],
          );

          return {
            outcome: 'resolved',
            fingerprint: alert.fingerprint,
            incident: mapIncidentRow(resolvedRow),
          };
        }

        // Firing alert: deduplicate against existing active incident with same fingerprint
        if (existingActive) {
          const updated = await client.query<IncidentRow>(
            `
              UPDATE incidents
              SET
                occurrence_count = occurrence_count + 1,
                last_seen_at = NOW(),
                title = $2,
                description = $3,
                severity = $4,
                labels = $5::jsonb,
                annotations = $6::jsonb
              WHERE id = $1
              RETURNING *;
            `,
            [
              existingActive.id,
              alert.title,
              alert.description,
              alert.severity,
              JSON.stringify(alert.labels),
              JSON.stringify(alert.annotations),
            ],
          );

          const updatedRow = updated.rows[0];
          if (!updatedRow) {
            throw AppError.database('Failed to update duplicate incident occurrence');
          }

          await client.query(
            `
              INSERT INTO incident_history (
                incident_id, event_type, from_status, to_status, message, metadata
              )
              VALUES ($1, $2, $3, $4, $5, $6::jsonb);
            `,
            [
              updatedRow.id,
              IncidentHistoryEventType.DUPLICATE_ALERT_RECEIVED,
              existingActive.status,
              existingActive.status,
              `Duplicate firing alert suppressed (occurrence #${updatedRow.occurrence_count})`,
              JSON.stringify({
                fingerprint: alert.fingerprint,
                detectedAt: alert.detectedAt,
                deliveryId,
              }),
            ],
          );

          return {
            outcome: 'duplicate',
            fingerprint: alert.fingerprint,
            incident: mapIncidentRow(updatedRow),
          };
        }

        // New firing incident
        const newId = generateIncidentId();
        const incidentCode = generateIncidentCode(alert.detectedAt);

        const inserted = await client.query<IncidentRow>(
          `
            INSERT INTO incidents (
              id,
              incident_code,
              external_id,
              fingerprint,
              alert_name,
              title,
              description,
              severity,
              status,
              source,
              service_name,
              environment,
              labels,
              annotations,
              occurrence_count,
              started_at,
              last_seen_at,
              resolved_at
            )
            VALUES (
              $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
              $13::jsonb, $14::jsonb, 1, $15::timestamptz, NOW(), NULL
            )
            RETURNING *;
          `,
          [
            newId,
            incidentCode,
            alert.externalId,
            alert.fingerprint,
            alert.alertName,
            alert.title,
            alert.description,
            alert.severity,
            IncidentStatus.OPEN,
            alert.source,
            alert.serviceName,
            alert.environment,
            JSON.stringify(alert.labels),
            JSON.stringify(alert.annotations),
            alert.detectedAt,
          ],
        );

        const createdRow = inserted.rows[0];
        if (!createdRow) {
          throw AppError.database('Failed to insert new incident');
        }

        await client.query(
          `
            INSERT INTO incident_history (
              incident_id, event_type, from_status, to_status, message, metadata
            )
            VALUES ($1, $2, NULL, $3, $4, $5::jsonb);
          `,
          [
            createdRow.id,
            IncidentHistoryEventType.CREATED,
            IncidentStatus.OPEN,
            `Incident ${incidentCode} created from Grafana alert "${alert.alertName}"`,
            JSON.stringify({
              fingerprint: alert.fingerprint,
              serviceName: alert.serviceName,
              severity: alert.severity,
              deliveryId,
            }),
          ],
        );

        return {
          outcome: 'created',
          fingerprint: alert.fingerprint,
          incident: mapIncidentRow(createdRow),
        };
      });
    } catch (err) {
      if (err instanceof AppError) {
        throw err;
      }
      logger.error('PostgreSQL error during alert ingestion', {
        fingerprint: alert.fingerprint,
        alertName: alert.alertName,
        error: err,
      });
      throw AppError.database('Failed to persist ingested alert in PostgreSQL', err);
    }
  }

  async list(
    filter: IncidentListFilter = {},
  ): Promise<{ incidents: Incident[]; total: number }> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filter.status) {
      params.push(filter.status);
      conditions.push(`status = $${params.length}`);
    }
    if (filter.severity) {
      params.push(filter.severity);
      conditions.push(`severity = $${params.length}`);
    }
    if (filter.serviceName) {
      params.push(filter.serviceName);
      conditions.push(`service_name = $${params.length}`);
    }
    if (filter.environment) {
      params.push(filter.environment);
      conditions.push(`environment = $${params.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = Math.min(200, Math.max(1, filter.limit ?? 50));
    const offset = Math.max(0, filter.offset ?? 0);

    const countResult = await queryDatabase<{ total: string }>(
      `SELECT COUNT(*)::text AS total FROM incidents ${whereClause}`,
      params,
    );
    const total = Number(countResult.rows[0]?.total ?? '0');

    const dataParams = [...params, limit, offset];
    const result = await queryDatabase<IncidentRow>(
      `
        SELECT * FROM incidents
        ${whereClause}
        ORDER BY started_at DESC
        LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}
      `,
      dataParams,
    );

    return {
      incidents: result.rows.map(mapIncidentRow),
      total,
    };
  }

  async findById(id: string): Promise<Incident | null> {
    const result = await queryDatabase<IncidentRow>(
      `SELECT * FROM incidents WHERE id = $1`,
      [id],
    );
    const row = result.rows[0];
    return row ? mapIncidentRow(row) : null;
  }

  async getHistory(incidentId: string): Promise<IncidentHistoryEntry[]> {
    const result = await queryDatabase<IncidentHistoryRow>(
      `SELECT * FROM incident_history WHERE incident_id = $1 ORDER BY created_at ASC`,
      [incidentId],
    );
    return result.rows.map(mapHistoryRow);
  }

  async appendHistoryEvent(input: {
    incidentId: string;
    eventType: IncidentHistoryEventType;
    fromStatus?: IncidentStatus | null;
    toStatus?: IncidentStatus | null;
    message: string;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    await queryDatabase(
      `
        INSERT INTO incident_history (
          incident_id, event_type, from_status, to_status, message, metadata
        )
        VALUES ($1, $2, $3, $4, $5, $6::jsonb);
      `,
      [
        input.incidentId,
        input.eventType,
        input.fromStatus ?? null,
        input.toStatus ?? null,
        input.message,
        JSON.stringify(input.metadata ?? {}),
      ],
    );
  }

  async updateStatus(
    id: string,
    targetStatus: IncidentStatus,
    reason?: string,
  ): Promise<Incident> {
    try {
      return await runInTransaction(async (client) => {
        const existingResult = await client.query<IncidentRow>(
          `SELECT * FROM incidents WHERE id = $1 FOR UPDATE`,
          [id],
        );
        const existing = existingResult.rows[0];
        if (!existing) {
          throw AppError.notFound(`Incident ${id} not found`);
        }

        if (!canTransitionIncidentStatus(existing.status, targetStatus)) {
          throw AppError.conflict(
            `Invalid incident lifecycle transition from ${existing.status} to ${targetStatus}`,
          );
        }

        if (existing.status === targetStatus) {
          return mapIncidentRow(existing);
        }

        const resolvedAt =
          targetStatus === IncidentStatus.RESOLVED
            ? new Date().toISOString()
            : targetStatus === IncidentStatus.OPEN
              ? null
              : existing.resolved_at
                ? existing.resolved_at.toISOString()
                : null;

        const updatedResult = await client.query<IncidentRow>(
          `
            UPDATE incidents
            SET status = $2, resolved_at = $3::timestamptz, updated_at = NOW()
            WHERE id = $1
            RETURNING *;
          `,
          [id, targetStatus, resolvedAt],
        );

        const updatedRow = updatedResult.rows[0];
        if (!updatedRow) {
          throw AppError.database('Failed to update incident status');
        }

        await client.query(
          `
            INSERT INTO incident_history (
              incident_id, event_type, from_status, to_status, message, metadata
            )
            VALUES ($1, $2, $3, $4, $5, $6::jsonb);
          `,
          [
            id,
            IncidentHistoryEventType.STATUS_CHANGED,
            existing.status,
            targetStatus,
            reason?.trim() || `Status transitioned from ${existing.status} to ${targetStatus}`,
            JSON.stringify({ reason: reason ?? null }),
          ],
        );

        return mapIncidentRow(updatedRow);
      });
    } catch (err) {
      if (err instanceof AppError) {
        throw err;
      }
      logger.error('Failed to update incident status in PostgreSQL', {
        incidentId: id,
        targetStatus,
        error: err,
      });
      throw AppError.database('Failed to update incident status', err);
    }
  }
}

export const incidentRepository = new IncidentRepository();
