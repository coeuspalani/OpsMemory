import { randomUUID } from 'crypto';
import {
  DiagnosticResult,
  EngineeringFeedback,
  FeedbackMemoryStatus,
  FeedbackVerdict,
  Investigation,
  InvestigationStatus,
  InvestigationStep,
  InvestigationStepStatus,
  InvestigationStepType,
  MemoryRetrievalResult,
  ResolutionPlanResult,
  RootCauseAnalysisResult,
  RootCauseDecision,
} from '@opsmemory/shared';
import { AppError } from '../../utils/app-error';
import { logger } from '../../utils/logger';
import { queryDatabase, withDatabaseClient } from '../pool';

export const ORCHESTRATION_STEP_ORDER: readonly InvestigationStepType[] = [
  InvestigationStepType.DIAGNOSTIC,
  InvestigationStepType.MEMORY_RECALL,
  InvestigationStepType.ROOT_CAUSE_ANALYSIS,
  InvestigationStepType.RESOLUTION_PLANNING,
  InvestigationStepType.LEARNING_RETENTION,
];

interface InvestigationRow {
  id: string;
  incident_id: string;
  tenant_id: string;
  status: InvestigationStatus;
  trigger_source: 'AUTO' | 'CHAT' | 'MANUAL';
  hypothesis: string | null;
  root_cause_summary: string | null;
  confidence_score: number | null;
  recommended_actions: string[];
  memory_references: string[];
  diagnostic_payload: DiagnosticResult | null;
  memory_payload: MemoryRetrievalResult | null;
  rca_payload: RootCauseAnalysisResult | null;
  resolution_payload: ResolutionPlanResult | null;
  degraded_stages: string[];
  failure_messages: string[];
  duration_ms: number | null;
  started_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface InvestigationStepRow {
  id: string;
  investigation_id: string;
  step_type: InvestigationStepType;
  status: InvestigationStepStatus;
  summary: string | null;
  payload: Record<string, unknown>;
  error_message: string | null;
  duration_ms: number | null;
  attempt_count: number;
  started_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
}

interface FeedbackRow {
  id: string;
  tenant_id: string;
  incident_id: string;
  investigation_id: string;
  verdict: FeedbackVerdict;
  root_cause_decision: RootCauseDecision;
  proposed_root_cause: string | null;
  verified_success: boolean;
  verified_root_cause: string | null;
  attempted_resolution: string | null;
  resolution_notes: string;
  additional_observations: string[];
  submitted_by: string;
  synced_to_memory: boolean;
  memory_degraded: boolean;
  memory_status: FeedbackMemoryStatus;
  memory_idempotency_key: string | null;
  corrected_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

function mapInvestigationRow(row: InvestigationRow): Investigation {
  return {
    id: row.id,
    incidentId: row.incident_id,
    tenantId: row.tenant_id,
    status: row.status,
    triggerSource: row.trigger_source,
    hypothesis: row.hypothesis,
    rootCauseSummary: row.root_cause_summary,
    confidenceScore: row.confidence_score,
    recommendedActions: row.recommended_actions ?? [],
    memoryReferences: row.memory_references ?? [],
    diagnosticResult: row.diagnostic_payload ?? null,
    memoryRetrievalResult: row.memory_payload ?? null,
    rcaResult: row.rca_payload ?? null,
    resolutionPlan: row.resolution_payload ?? null,
    degradedStages: row.degraded_stages ?? [],
    failureMessages: row.failure_messages ?? [],
    durationMs: row.duration_ms,
    startedAt: row.started_at ? row.started_at.toISOString() : null,
    completedAt: row.completed_at ? row.completed_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function mapStepRow(row: InvestigationStepRow): InvestigationStep {
  return {
    id: row.id,
    investigationId: row.investigation_id,
    stepType: row.step_type,
    status: row.status,
    summary: row.summary,
    payload: row.payload ?? {},
    errorMessage: row.error_message,
    durationMs: row.duration_ms,
    attemptCount: row.attempt_count ?? 1,
    startedAt: row.started_at ? row.started_at.toISOString() : null,
    completedAt: row.completed_at ? row.completed_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
  };
}

function mapFeedbackRow(row: FeedbackRow): EngineeringFeedback {
  return {
    id: row.id,
    tenantId: row.tenant_id ?? 'default',
    incidentId: row.incident_id,
    investigationId: row.investigation_id,
    verdict: row.verdict,
    rootCauseDecision: row.root_cause_decision ?? RootCauseDecision.CONFIRMED,
    proposedRootCause: row.proposed_root_cause ?? null,
    verifiedSuccess: row.verified_success,
    verifiedRootCause: row.verified_root_cause,
    attemptedResolution: row.attempted_resolution,
    resolutionNotes: row.resolution_notes,
    additionalObservations: row.additional_observations ?? [],
    submittedBy: row.submitted_by,
    syncedToMemory: row.synced_to_memory,
    memoryDegraded: row.memory_degraded,
    memoryStatus: row.memory_status ?? (row.synced_to_memory ? 'RETAINED' : 'PENDING'),
    memoryIdempotencyKey: row.memory_idempotency_key ?? null,
    correctedAt: row.corrected_at ? row.corrected_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export interface InvestigationStatePatch {
  status?: InvestigationStatus;
  hypothesis?: string | null;
  rootCauseSummary?: string | null;
  confidenceScore?: number | null;
  recommendedActions?: string[];
  memoryReferences?: string[];
  diagnosticResult?: DiagnosticResult | null;
  memoryRetrievalResult?: MemoryRetrievalResult | null;
  rcaResult?: RootCauseAnalysisResult | null;
  resolutionPlan?: ResolutionPlanResult | null;
  degradedStages?: string[];
  failureMessages?: string[];
  durationMs?: number | null;
  completedAt?: string | null;
}

export interface InvestigationStore {
  createOrGetActive(params: {
    incidentId: string;
    tenantId: string;
    triggerSource: 'AUTO' | 'CHAT' | 'MANUAL';
  }): Promise<{ created: boolean; investigation: Investigation; timeline: InvestigationStep[] }>;
  findById(id: string): Promise<Investigation | null>;
  listByIncidentId(incidentId: string): Promise<Investigation[]>;
  getTimeline(investigationId: string): Promise<InvestigationStep[]>;
  markStepInProgress(
    investigationId: string,
    stepType: InvestigationStepType,
    attemptCount: number,
  ): Promise<void>;
  completeStep(
    investigationId: string,
    stepType: InvestigationStepType,
    data: {
      status: InvestigationStepStatus;
      summary: string;
      payload: Record<string, unknown>;
      errorMessage: string | null;
      durationMs: number;
      attemptCount: number;
    },
  ): Promise<void>;
  updateInvestigationState(
    investigationId: string,
    patch: InvestigationStatePatch,
  ): Promise<Investigation>;
  saveEngineeringFeedback(input: {
    tenantId: string;
    incidentId: string;
    investigationId: string;
    verdict: FeedbackVerdict;
    rootCauseDecision: RootCauseDecision;
    proposedRootCause: string | null;
    verifiedSuccess: boolean;
    verifiedRootCause: string | null;
    attemptedResolution: string | null;
    resolutionNotes: string;
    additionalObservations: string[];
    submittedBy: string;
    syncedToMemory: boolean;
    memoryDegraded: boolean;
    memoryStatus: FeedbackMemoryStatus;
    memoryIdempotencyKey: string;
    correctedAt: string | null;
  }): Promise<EngineeringFeedback>;
  findFeedbackByIdempotencyKey?(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<EngineeringFeedback | null>;
  listFeedbackByInvestigationId?(
    investigationId: string,
  ): Promise<EngineeringFeedback[]>;
  listVerifiedFeedback?(filter: {
    incidentId?: string;
    serviceName?: string;
    limit?: number;
  }): Promise<EngineeringFeedback[]>;
}

export class InvestigationRepository implements InvestigationStore {
  async createOrGetActive(params: {
    incidentId: string;
    tenantId: string;
    triggerSource: 'AUTO' | 'CHAT' | 'MANUAL';
  }): Promise<{ created: boolean; investigation: Investigation; timeline: InvestigationStep[] }> {
    try {
      return await withDatabaseClient(async (client) => {
        await client.query('BEGIN');
        try {
          const existingRes = await client.query<InvestigationRow>(
            `
              SELECT * FROM investigations
              WHERE incident_id = $1 AND status IN ('PENDING', 'RUNNING')
              FOR UPDATE
            `,
            [params.incidentId],
          );

          const existing = existingRes.rows[0];
          if (existing) {
            const stepsRes = await client.query<InvestigationStepRow>(
              `SELECT * FROM investigation_steps WHERE investigation_id = $1 ORDER BY created_at ASC`,
              [existing.id],
            );
            await client.query('COMMIT');
            return {
              created: false,
              investigation: mapInvestigationRow(existing),
              timeline: stepsRes.rows.map(mapStepRow),
            };
          }

          const newId = randomUUID();
          const insertedRes = await client.query<InvestigationRow>(
            `
              INSERT INTO investigations (
                id, incident_id, tenant_id, status, trigger_source, started_at
              )
              VALUES ($1, $2, $3, $4, $5, NOW())
              RETURNING *;
            `,
            [
              newId,
              params.incidentId,
              params.tenantId,
              InvestigationStatus.RUNNING,
              params.triggerSource,
            ],
          );

          const createdRow = insertedRes.rows[0];
          if (!createdRow) {
            throw AppError.database('Failed to insert investigation row');
          }

          const timeline: InvestigationStep[] = [];
          for (const stepType of ORCHESTRATION_STEP_ORDER) {
            const stepRes = await client.query<InvestigationStepRow>(
              `
                INSERT INTO investigation_steps (
                  id, investigation_id, step_type, status, payload, attempt_count
                )
                VALUES ($1, $2, $3, $4, '{}'::jsonb, 0)
                RETURNING *;
              `,
              [randomUUID(), newId, stepType, InvestigationStepStatus.PENDING],
            );
            if (stepRes.rows[0]) {
              timeline.push(mapStepRow(stepRes.rows[0]));
            }
          }

          await client.query('COMMIT');
          return {
            created: true,
            investigation: mapInvestigationRow(createdRow),
            timeline,
          };
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        }
      });
    } catch (err) {
      if (err instanceof AppError) throw err;
      logger.error('Failed to create or fetch active investigation', {
        incidentId: params.incidentId,
        error: err,
      });
      throw AppError.database('Failed to initialize investigation record', err);
    }
  }

  async findById(id: string): Promise<Investigation | null> {
    const res = await queryDatabase<InvestigationRow>(
      `SELECT * FROM investigations WHERE id = $1`,
      [id],
    );
    const row = res.rows[0];
    return row ? mapInvestigationRow(row) : null;
  }

  async listByIncidentId(incidentId: string): Promise<Investigation[]> {
    const res = await queryDatabase<InvestigationRow>(
      `SELECT * FROM investigations WHERE incident_id = $1 ORDER BY created_at DESC`,
      [incidentId],
    );
    return res.rows.map(mapInvestigationRow);
  }

  async getTimeline(investigationId: string): Promise<InvestigationStep[]> {
    const res = await queryDatabase<InvestigationStepRow>(
      `SELECT * FROM investigation_steps WHERE investigation_id = $1 ORDER BY created_at ASC`,
      [investigationId],
    );
    return res.rows.map(mapStepRow);
  }

  async markStepInProgress(
    investigationId: string,
    stepType: InvestigationStepType,
    attemptCount: number,
  ): Promise<void> {
    await queryDatabase(
      `
        UPDATE investigation_steps
        SET
          status = $3,
          attempt_count = $4,
          started_at = COALESCE(started_at, NOW()),
          error_message = NULL
        WHERE investigation_id = $1 AND step_type = $2;
      `,
      [investigationId, stepType, InvestigationStepStatus.IN_PROGRESS, attemptCount],
    );
  }

  async completeStep(
    investigationId: string,
    stepType: InvestigationStepType,
    data: {
      status: InvestigationStepStatus;
      summary: string;
      payload: Record<string, unknown>;
      errorMessage: string | null;
      durationMs: number;
      attemptCount: number;
    },
  ): Promise<void> {
    await queryDatabase(
      `
        UPDATE investigation_steps
        SET
          status = $3,
          summary = $4,
          payload = $5::jsonb,
          error_message = $6,
          duration_ms = $7,
          attempt_count = $8,
          completed_at = NOW()
        WHERE investigation_id = $1 AND step_type = $2;
      `,
      [
        investigationId,
        stepType,
        data.status,
        data.summary,
        JSON.stringify(data.payload),
        data.errorMessage,
        data.durationMs,
        data.attemptCount,
      ],
    );
  }

  async updateInvestigationState(
    investigationId: string,
    patch: InvestigationStatePatch,
  ): Promise<Investigation> {
    const existing = await this.findById(investigationId);
    if (!existing) {
      throw AppError.notFound(`Investigation ${investigationId} not found`);
    }

    const res = await queryDatabase<InvestigationRow>(
      `
        UPDATE investigations
        SET
          status = $2,
          hypothesis = $3,
          root_cause_summary = $4,
          confidence_score = $5,
          recommended_actions = $6::jsonb,
          memory_references = $7::jsonb,
          diagnostic_payload = $8::jsonb,
          memory_payload = $9::jsonb,
          rca_payload = $10::jsonb,
          resolution_payload = $11::jsonb,
          degraded_stages = $12::jsonb,
          failure_messages = $13::jsonb,
          duration_ms = $14,
          completed_at = $15::timestamptz,
          updated_at = NOW()
        WHERE id = $1
        RETURNING *;
      `,
      [
        investigationId,
        patch.status ?? existing.status,
        patch.hypothesis !== undefined ? patch.hypothesis : existing.hypothesis,
        patch.rootCauseSummary !== undefined
          ? patch.rootCauseSummary
          : existing.rootCauseSummary,
        patch.confidenceScore !== undefined
          ? patch.confidenceScore
          : existing.confidenceScore,
        JSON.stringify(patch.recommendedActions ?? existing.recommendedActions),
        JSON.stringify(patch.memoryReferences ?? existing.memoryReferences),
        JSON.stringify(
          patch.diagnosticResult !== undefined
            ? patch.diagnosticResult
            : existing.diagnosticResult,
        ),
        JSON.stringify(
          patch.memoryRetrievalResult !== undefined
            ? patch.memoryRetrievalResult
            : existing.memoryRetrievalResult,
        ),
        JSON.stringify(
          patch.rcaResult !== undefined ? patch.rcaResult : existing.rcaResult,
        ),
        JSON.stringify(
          patch.resolutionPlan !== undefined
            ? patch.resolutionPlan
            : existing.resolutionPlan,
        ),
        JSON.stringify(patch.degradedStages ?? existing.degradedStages),
        JSON.stringify(patch.failureMessages ?? existing.failureMessages),
        patch.durationMs !== undefined ? patch.durationMs : existing.durationMs,
        patch.completedAt !== undefined ? patch.completedAt : existing.completedAt,
      ],
    );

    const row = res.rows[0];
    if (!row) {
      throw AppError.database('Failed to update investigation state');
    }
    return mapInvestigationRow(row);
  }

  async saveEngineeringFeedback(input: {
    tenantId: string;
    incidentId: string;
    investigationId: string;
    verdict: FeedbackVerdict;
    rootCauseDecision: RootCauseDecision;
    proposedRootCause: string | null;
    verifiedSuccess: boolean;
    verifiedRootCause: string | null;
    attemptedResolution: string | null;
    resolutionNotes: string;
    additionalObservations: string[];
    submittedBy: string;
    syncedToMemory: boolean;
    memoryDegraded: boolean;
    memoryStatus: FeedbackMemoryStatus;
    memoryIdempotencyKey: string;
    correctedAt: string | null;
  }): Promise<EngineeringFeedback> {
    const res = await queryDatabase<FeedbackRow>(
      `
        INSERT INTO engineering_feedback (
          id,
          tenant_id,
          incident_id,
          investigation_id,
          verdict,
          root_cause_decision,
          proposed_root_cause,
          verified_success,
          verified_root_cause,
          attempted_resolution,
          resolution_notes,
          additional_observations,
          submitted_by,
          synced_to_memory,
          memory_degraded,
          memory_status,
          memory_idempotency_key,
          corrected_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14, $15, $16, $17, $18::timestamptz)
        RETURNING *;
      `,
      [
        randomUUID(),
        input.tenantId,
        input.incidentId,
        input.investigationId,
        input.verdict,
        input.rootCauseDecision,
        input.proposedRootCause,
        input.verifiedSuccess,
        input.verifiedRootCause,
        input.attemptedResolution,
        input.resolutionNotes,
        JSON.stringify(input.additionalObservations),
        input.submittedBy,
        input.syncedToMemory,
        input.memoryDegraded,
        input.memoryStatus,
        input.memoryIdempotencyKey,
        input.correctedAt,
      ],
    );

    const row = res.rows[0];
    if (!row) {
      throw AppError.database('Failed to save engineering feedback');
    }
    return mapFeedbackRow(row);
  }

  async findFeedbackByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<EngineeringFeedback | null> {
    const res = await queryDatabase<FeedbackRow>(
      `
        SELECT * FROM engineering_feedback
        WHERE tenant_id = $1
          AND memory_idempotency_key = $2
          AND synced_to_memory = TRUE
        ORDER BY created_at DESC
        LIMIT 1
      `,
      [tenantId, idempotencyKey],
    );
    const row = res.rows[0];
    return row ? mapFeedbackRow(row) : null;
  }

  async listFeedbackByInvestigationId(
    investigationId: string,
  ): Promise<EngineeringFeedback[]> {
    const res = await queryDatabase<FeedbackRow>(
      `SELECT * FROM engineering_feedback WHERE investigation_id = $1 ORDER BY created_at ASC`,
      [investigationId],
    );
    return res.rows.map(mapFeedbackRow);
  }

  async listVerifiedFeedback(filter: {
    incidentId?: string;
    serviceName?: string;
    limit?: number;
  }): Promise<EngineeringFeedback[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filter.incidentId) {
      params.push(filter.incidentId);
      conditions.push(`ef.incident_id = $${params.length}`);
    }
    if (filter.serviceName) {
      params.push(filter.serviceName);
      conditions.push(`i.service_name = $${params.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = Math.min(50, Math.max(1, filter.limit ?? 20));
    params.push(limit);

    const res = await queryDatabase<FeedbackRow>(
      `
        SELECT ef.*
        FROM engineering_feedback ef
        INNER JOIN incidents i ON i.id = ef.incident_id
        ${whereClause}
        ORDER BY ef.created_at DESC
        LIMIT $${params.length}
      `,
      params,
    );
    return res.rows.map(mapFeedbackRow);
  }
}

export const investigationRepository = new InvestigationRepository();
