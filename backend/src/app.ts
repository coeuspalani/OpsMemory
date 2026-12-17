import cors from 'cors';
import express, { Express } from 'express';
import helmet from 'helmet';
import { getEnvConfig } from './config/env';
import { errorHandler, notFoundHandler } from './middleware/error.middleware';
import { requestContextMiddleware } from './middleware/request-context.middleware';
import { requestLoggerMiddleware } from './middleware/request-logger.middleware';
import { createApiRouter } from './routes';
import { createHealthRouter } from './routes/health.routes';

export function createApp(): Express {
  const config = getEnvConfig();
  const app = express();

  app.disable('x-powered-by');
  app.use(helmet());
  app.use(
    cors({
      origin: config.CORS_ORIGIN.split(',').map((origin) => origin.trim()),
      credentials: true,
    }),
  );
  app.use(express.json({ limit: '1mb' }));

  // Attach requestId / investigationId context and structured access logging
  app.use(requestContextMiddleware);
  app.use(requestLoggerMiddleware);

  // Root-level container probe routes + versioned API routes
  app.use('/health', createHealthRouter());
  app.use('/api/v1', createApiRouter());

  // Centralized 404 and error handling
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
