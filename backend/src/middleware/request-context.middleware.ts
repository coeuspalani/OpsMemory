import { randomBytes, randomUUID } from 'crypto';
import { NextFunction, Request, Response } from 'express';
import { runWithRequestContext } from '../utils/request-context';

export const REQUEST_ID_HEADER = 'x-request-id';
export const INVESTIGATION_ID_HEADER = 'x-investigation-id';
export const INCIDENT_ID_HEADER = 'x-incident-id';
export const CONVERSATION_ID_HEADER = 'x-conversation-id';

function readHeaderValue(req: Request, headerName: string): string | undefined {
  const raw = req.header(headerName);
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseTraceIdFromHeader(req: Request): string {
  const traceparent = readHeaderValue(req, 'traceparent');
  if (traceparent) {
    const parts = traceparent.split('-');
    if (parts.length === 4 && /^[0-9a-f]{32}$/i.test(parts[1] ?? '')) {
      return parts[1]!.toLowerCase();
    }
  }
  return randomBytes(16).toString('hex');
}

export function requestContextMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const requestId = readHeaderValue(req, REQUEST_ID_HEADER) ?? randomUUID();
  const traceId = parseTraceIdFromHeader(req);
  const investigationId = readHeaderValue(req, INVESTIGATION_ID_HEADER);
  const incidentId = readHeaderValue(req, INCIDENT_ID_HEADER);
  const conversationId = readHeaderValue(req, CONVERSATION_ID_HEADER);
  const tenantId = readHeaderValue(req, 'x-tenant-id');
  const userId = readHeaderValue(req, 'x-user-id');

  res.setHeader('X-Request-Id', requestId);
  res.setHeader('X-Trace-Id', traceId);
  if (investigationId) {
    res.setHeader('X-Investigation-Id', investigationId);
  }

  runWithRequestContext(
    {
      requestId,
      traceId,
      tenantId,
      userId,
      incidentId,
      investigationId,
      conversationId,
    },
    () => {
      next();
    },
  );
}
