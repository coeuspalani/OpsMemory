import { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { ApiErrorResponse, ErrorCode } from '@opsmemory/shared';
import { AppError } from '../utils/app-error';
import { logger } from '../utils/logger';
import { getRequestContext } from '../utils/request-context';

export function notFoundHandler(req: Request, _res: Response, next: NextFunction): void {
  next(AppError.notFound(`Route not found: ${req.method} ${req.originalUrl}`));
}

export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction,
): void {
  const ctx = getRequestContext();
  const requestId = ctx?.requestId ?? 'unknown';
  const investigationId = ctx?.investigationId;

  let statusCode = 500;
  let code = ErrorCode.INTERNAL_ERROR;
  let message = 'An unexpected internal error occurred';
  let details: ApiErrorResponse['error']['details'];

  if (err instanceof ZodError) {
    statusCode = 400;
    code = ErrorCode.VALIDATION_ERROR;
    message = 'Request validation failed';
    details = err.issues.map((issue) => ({
      field: issue.path.join('.') || undefined,
      message: issue.message,
      code: issue.code,
    }));
  } else if (err instanceof AppError) {
    statusCode = err.statusCode;
    code = err.code;
    message = err.message;
    details = err.details;
  } else if (err instanceof SyntaxError && 'body' in err) {
    statusCode = 400;
    code = ErrorCode.VALIDATION_ERROR;
    message = 'Malformed JSON request body';
  }

  const logMeta = {
    method: req.method,
    path: req.originalUrl,
    statusCode,
    errorCode: code,
    error: err,
  };

  if (statusCode >= 500) {
    logger.error('Request failed with server error', logMeta);
  } else {
    logger.warn('Request failed with client error', logMeta);
  }

  const payload: ApiErrorResponse = {
    error: {
      code,
      message,
      requestId,
      ...(investigationId ? { investigationId } : {}),
      ...(details && details.length > 0 ? { details } : {}),
    },
    timestamp: new Date().toISOString(),
  };

  res.status(statusCode).json(payload);
}
