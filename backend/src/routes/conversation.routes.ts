import { Router } from 'express';
import { z } from 'zod';
import { conversationController } from '../controllers/conversation.controller';
import { validateRequest } from '../middleware/validate.middleware';

const ConversationParamsSchema = z.object({
  id: z.string().uuid('Conversation ID must be a valid UUID'),
});

const CreateConversationBodySchema = z
  .object({
    incidentId: z.string().uuid().optional(),
    serviceName: z.string().trim().min(1).max(100).optional(),
    title: z.string().trim().min(1).max(200).optional(),
  })
  .optional();

const ListConversationsQuerySchema = z.object({
  incidentId: z.string().uuid().optional(),
});

const SendMessageBodySchema = z.object({
  message: z.string().trim().min(1, 'message cannot be empty').max(4000),
  incidentId: z.string().uuid().optional(),
  serviceName: z.string().trim().min(1).max(100).optional(),
});

export function createConversationRouter(): Router {
  const router = Router();

  router.post(
    '/',
    validateRequest({ body: CreateConversationBodySchema }),
    conversationController.createSession,
  );
  router.get(
    '/',
    validateRequest({ query: ListConversationsQuerySchema }),
    conversationController.listSessions,
  );
  router.get(
    '/:id',
    validateRequest({ params: ConversationParamsSchema }),
    conversationController.restoreSession,
  );
  router.post(
    '/:id/messages',
    validateRequest({
      params: ConversationParamsSchema,
      body: SendMessageBodySchema,
    }),
    conversationController.sendMessage,
  );
  router.post(
    '/:id/messages/stream',
    validateRequest({
      params: ConversationParamsSchema,
      body: SendMessageBodySchema,
    }),
    conversationController.streamMessage,
  );

  return router;
}
