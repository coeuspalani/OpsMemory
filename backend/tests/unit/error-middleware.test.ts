import { describe, expect, it, vi } from 'vitest';
import { Request, Response } from 'express';
import { z } from 'zod';
import { ErrorCode } from '@opsmemory/shared';
import { errorHandler } from '../../src/middleware/error.middleware';
import { AppError } from '../../src/utils/app-error';
import { runWithRequestContext } from '../../src/utils/request-context';

function createMockResponse(): { res: Response; statusMock: ReturnType<typeof vi.fn>; jsonMock: ReturnType<typeof vi.fn> } {
  const jsonMock = vi.fn();
  const statusMock = vi.fn().mockReturnValue({ json: jsonMock });
  const res = {
    status: statusMock,
  } as unknown as Response;
  return { res, statusMock, jsonMock };
}

describe('errorHandler middleware', () => {
  const mockReq = {
    method: 'GET',
    originalUrl: '/api/v1/test',
  } as Request;

  it('formats ZodError with VALIDATION_ERROR and request/investigation IDs', () => {
    const schema = z.object({ title: z.string().min(3) });
    const parsed = schema.safeParse({ title: 'a' });
    expect(parsed.success).toBe(false);

    const { res, statusMock, jsonMock } = createMockResponse();

    runWithRequestContext({ requestId: 'req-123', investigationId: 'inv-456' }, () => {
      if (!parsed.success) {
        errorHandler(parsed.error, mockReq, res, vi.fn());
      }
    });

    expect(statusMock).toHaveBeenCalledWith(400);
    expect(jsonMock).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({
          code: ErrorCode.VALIDATION_ERROR,
          requestId: 'req-123',
          investigationId: 'inv-456',
          details: expect.arrayContaining([
            expect.objectContaining({ field: 'title' }),
          ]),
        }),
      }),
    );
  });

  it('formats AppError cleanly', () => {
    const { res, statusMock, jsonMock } = createMockResponse();

    runWithRequestContext({ requestId: 'req-999' }, () => {
      errorHandler(AppError.notFound('Incident missing'), mockReq, res, vi.fn());
    });

    expect(statusMock).toHaveBeenCalledWith(404);
    expect(jsonMock).toHaveBeenCalledWith(
      expect.objectContaining({
        error: {
          code: ErrorCode.NOT_FOUND,
          message: 'Incident missing',
          requestId: 'req-999',
        },
      }),
    );
  });
});
