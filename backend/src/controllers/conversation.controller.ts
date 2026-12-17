import { NextFunction, Request, Response } from 'express';
import { getEnvConfig } from '../config/env';
import { conversationalIntelligenceService } from '../services/chat/conversational-intelligence.service';

function resolveIdentity(req: Request): { tenantId: string; userId: string } {
  const tenantId =
    req.header('x-tenant-id')?.trim() || getEnvConfig().DEFAULT_TENANT_ID;
  const userId = req.header('x-user-id')?.trim() || 'sre-default';
  return { tenantId, userId };
}

export class ConversationController {
  createSession = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const { tenantId, userId } = resolveIdentity(req);
      const body = (req.body ?? {}) as {
        incidentId?: string;
        serviceName?: string;
        title?: string;
      };

      const conversation = await conversationalIntelligenceService.createSession({
        tenantId,
        userId,
        incidentId: body.incidentId,
        serviceName: body.serviceName,
        title: body.title,
      });

      res.status(201).json({ conversation });
    } catch (err) {
      next(err);
    }
  };

  listSessions = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const { tenantId, userId } = resolveIdentity(req);
      const incidentId =
        typeof req.query.incidentId === 'string' ? req.query.incidentId : undefined;

      const conversations = await conversationalIntelligenceService.listSessions({
        tenantId,
        userId,
        incidentId,
      });

      res.status(200).json({ conversations });
    } catch (err) {
      next(err);
    }
  };

  restoreSession = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const { tenantId, userId } = resolveIdentity(req);
      const conversationId = String(req.params.id);

      const session = await conversationalIntelligenceService.restoreSession(
        conversationId,
        { tenantId, userId },
      );

      res.status(200).json(session);
    } catch (err) {
      next(err);
    }
  };

  sendMessage = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const { tenantId, userId } = resolveIdentity(req);
      const conversationId = String(req.params.id);
      const body = req.body as {
        message: string;
        incidentId?: string;
        serviceName?: string;
      };

      const result = await conversationalIntelligenceService.sendMessage({
        conversationId,
        tenantId,
        userId,
        message: body.message,
        incidentId: body.incidentId,
        serviceName: body.serviceName,
      });

      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  };

  streamMessage = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const { tenantId, userId } = resolveIdentity(req);
      const conversationId = String(req.params.id);
      const body = req.body as {
        message: string;
        incidentId?: string;
        serviceName?: string;
      };

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();

      const writeEvent = (event: string, data: unknown) => {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };

      writeEvent('status', { stage: 'retrieving_context' });

      const result = await conversationalIntelligenceService.sendMessage({
        conversationId,
        tenantId,
        userId,
        message: body.message,
        incidentId: body.incidentId,
        serviceName: body.serviceName,
      });

      if (result.toolExecutions.length > 0) {
        writeEvent('tools', { toolExecutions: result.toolExecutions });
      }

      // Stream assistant reply in clean word-boundary chunks
      const content = result.assistantMessage.content;
      const tokens = content.match(/\S+\s*/g) ?? [content];
      const chunkSize = 8;
      for (let i = 0; i < tokens.length; i += chunkSize) {
        writeEvent('token', { chunk: tokens.slice(i, i + chunkSize).join('') });
      }

      writeEvent('complete', result);
      res.end();
    } catch (err) {
      if (res.headersSent) {
        res.write(
          `event: error\ndata: ${JSON.stringify({ message: err instanceof Error ? err.message : 'Stream failed' })}\n\n`,
        );
        res.end();
        return;
      }
      next(err);
    }
  };
}

export const conversationController = new ConversationController();
