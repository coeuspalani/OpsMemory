import { randomUUID } from 'crypto';
import {
  Conversation,
  ConversationMessage,
  ConversationMessageRole,
} from '@opsmemory/shared';
import { AppError } from '../../utils/app-error';
import { queryDatabase } from '../pool';

interface ConversationRow {
  id: string;
  tenant_id: string;
  user_id: string | null;
  incident_id: string | null;
  active_investigation_id: string | null;
  active_service: string | null;
  title: string;
  summary: string | null;
  summarized_message_count: number;
  created_by: string | null;
  last_message_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface ConversationMessageRow {
  id: string;
  conversation_id: string;
  incident_id: string | null;
  investigation_id: string | null;
  role: ConversationMessageRole;
  content: string;
  metadata: Record<string, unknown>;
  created_at: Date;
}

function mapConversationRow(row: ConversationRow): Conversation {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    userId: row.user_id,
    incidentId: row.incident_id,
    activeInvestigationId: row.active_investigation_id,
    activeService: row.active_service,
    title: row.title,
    summary: row.summary,
    summarizedMessageCount: row.summarized_message_count ?? 0,
    createdBy: row.created_by,
    lastMessageAt: row.last_message_at ? row.last_message_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function mapMessageRow(row: ConversationMessageRow): ConversationMessage {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    incidentId: row.incident_id,
    investigationId: row.investigation_id,
    role: row.role,
    content: row.content,
    metadata: row.metadata ?? {},
    createdAt: row.created_at.toISOString(),
  };
}

export interface ConversationContextPatch {
  incidentId?: string | null;
  activeInvestigationId?: string | null;
  activeService?: string | null;
  summary?: string | null;
  summarizedMessageCount?: number;
  title?: string;
  lastMessageAt?: string;
}

export interface ConversationStore {
  createConversation(input: {
    tenantId: string;
    userId: string;
    incidentId?: string | null;
    activeInvestigationId?: string | null;
    activeService?: string | null;
    title: string;
  }): Promise<Conversation>;
  findById(
    id: string,
    scope?: { tenantId: string; userId?: string },
  ): Promise<Conversation | null>;
  listByScope(scope: {
    tenantId: string;
    userId?: string;
    incidentId?: string;
    limit?: number;
  }): Promise<Conversation[]>;
  appendMessage(input: {
    conversationId: string;
    incidentId?: string | null;
    investigationId?: string | null;
    role: ConversationMessageRole;
    content: string;
    metadata?: Record<string, unknown>;
  }): Promise<ConversationMessage>;
  getMessages(conversationId: string, limit?: number): Promise<ConversationMessage[]>;
  updateContext(
    conversationId: string,
    patch: ConversationContextPatch,
  ): Promise<Conversation>;
}

export class ConversationRepository implements ConversationStore {
  async createConversation(input: {
    tenantId: string;
    userId: string;
    incidentId?: string | null;
    activeInvestigationId?: string | null;
    activeService?: string | null;
    title: string;
  }): Promise<Conversation> {
    const res = await queryDatabase<ConversationRow>(
      `
        INSERT INTO conversations (
          id,
          tenant_id,
          user_id,
          incident_id,
          active_investigation_id,
          active_service,
          title,
          created_by
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        RETURNING *;
      `,
      [
        randomUUID(),
        input.tenantId,
        input.userId,
        input.incidentId ?? null,
        input.activeInvestigationId ?? null,
        input.activeService ?? null,
        input.title,
        input.userId,
      ],
    );

    const row = res.rows[0];
    if (!row) {
      throw AppError.database('Failed to create conversation');
    }
    return mapConversationRow(row);
  }

  async findById(
    id: string,
    scope?: { tenantId: string; userId?: string },
  ): Promise<Conversation | null> {
    const conditions = ['id = $1'];
    const params: unknown[] = [id];

    if (scope?.tenantId) {
      params.push(scope.tenantId);
      conditions.push(`tenant_id = $${params.length}`);
    }
    if (scope?.userId) {
      params.push(scope.userId);
      conditions.push(`(user_id = $${params.length} OR user_id IS NULL)`);
    }

    const res = await queryDatabase<ConversationRow>(
      `SELECT * FROM conversations WHERE ${conditions.join(' AND ')}`,
      params,
    );
    const row = res.rows[0];
    return row ? mapConversationRow(row) : null;
  }

  async listByScope(scope: {
    tenantId: string;
    userId?: string;
    incidentId?: string;
    limit?: number;
  }): Promise<Conversation[]> {
    const conditions = ['tenant_id = $1'];
    const params: unknown[] = [scope.tenantId];

    if (scope.userId) {
      params.push(scope.userId);
      conditions.push(`user_id = $${params.length}`);
    }
    if (scope.incidentId) {
      params.push(scope.incidentId);
      conditions.push(`incident_id = $${params.length}`);
    }

    const limit = Math.min(100, Math.max(1, scope.limit ?? 30));
    params.push(limit);

    const res = await queryDatabase<ConversationRow>(
      `
        SELECT * FROM conversations
        WHERE ${conditions.join(' AND ')}
        ORDER BY updated_at DESC
        LIMIT $${params.length}
      `,
      params,
    );
    return res.rows.map(mapConversationRow);
  }

  async appendMessage(input: {
    conversationId: string;
    incidentId?: string | null;
    investigationId?: string | null;
    role: ConversationMessageRole;
    content: string;
    metadata?: Record<string, unknown>;
  }): Promise<ConversationMessage> {
    const res = await queryDatabase<ConversationMessageRow>(
      `
        INSERT INTO conversation_messages (
          id,
          conversation_id,
          incident_id,
          investigation_id,
          role,
          content,
          metadata
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
        RETURNING *;
      `,
      [
        randomUUID(),
        input.conversationId,
        input.incidentId ?? null,
        input.investigationId ?? null,
        input.role,
        input.content,
        JSON.stringify(input.metadata ?? {}),
      ],
    );

    const row = res.rows[0];
    if (!row) {
      throw AppError.database('Failed to persist conversation message');
    }

    await queryDatabase(
      `UPDATE conversations SET last_message_at = NOW(), updated_at = NOW() WHERE id = $1`,
      [input.conversationId],
    );

    return mapMessageRow(row);
  }

  async getMessages(conversationId: string, limit = 100): Promise<ConversationMessage[]> {
    const res = await queryDatabase<ConversationMessageRow>(
      `
        SELECT * FROM conversation_messages
        WHERE conversation_id = $1
        ORDER BY created_at ASC
        LIMIT $2
      `,
      [conversationId, limit],
    );
    return res.rows.map(mapMessageRow);
  }

  async updateContext(
    conversationId: string,
    patch: ConversationContextPatch,
  ): Promise<Conversation> {
    const existing = await this.findById(conversationId);
    if (!existing) {
      throw AppError.notFound(`Conversation ${conversationId} not found`);
    }

    const res = await queryDatabase<ConversationRow>(
      `
        UPDATE conversations
        SET
          incident_id = $2,
          active_investigation_id = $3,
          active_service = $4,
          summary = $5,
          summarized_message_count = $6,
          title = $7,
          last_message_at = COALESCE($8::timestamptz, last_message_at),
          updated_at = NOW()
        WHERE id = $1
        RETURNING *;
      `,
      [
        conversationId,
        patch.incidentId !== undefined ? patch.incidentId : existing.incidentId,
        patch.activeInvestigationId !== undefined
          ? patch.activeInvestigationId
          : existing.activeInvestigationId,
        patch.activeService !== undefined ? patch.activeService : existing.activeService,
        patch.summary !== undefined ? patch.summary : existing.summary,
        patch.summarizedMessageCount ?? existing.summarizedMessageCount,
        patch.title ?? existing.title,
        patch.lastMessageAt ?? null,
      ],
    );

    const row = res.rows[0];
    if (!row) {
      throw AppError.database('Failed to update conversation context');
    }
    return mapConversationRow(row);
  }
}

export const conversationRepository = new ConversationRepository();
