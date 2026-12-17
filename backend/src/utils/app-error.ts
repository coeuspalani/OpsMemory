import { ApiErrorDetail, ErrorCode } from '@opsmemory/shared';

export interface AppErrorOptions {
  code: ErrorCode;
  statusCode: number;
  message: string;
  details?: ApiErrorDetail[];
  cause?: unknown;
  isOperational?: boolean;
}

export class AppError extends Error {
  public readonly code: ErrorCode;
  public readonly statusCode: number;
  public readonly details?: ApiErrorDetail[];
  public readonly isOperational: boolean;

  constructor(options: AppErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AppError';
    this.code = options.code;
    this.statusCode = options.statusCode;
    this.details = options.details;
    this.isOperational = options.isOperational ?? true;
    Object.setPrototypeOf(this, new.target.prototype);
  }

  static validation(message: string, details?: ApiErrorDetail[]): AppError {
    return new AppError({
      code: ErrorCode.VALIDATION_ERROR,
      statusCode: 400,
      message,
      details,
    });
  }

  static notFound(message: string): AppError {
    return new AppError({
      code: ErrorCode.NOT_FOUND,
      statusCode: 404,
      message,
    });
  }

  static conflict(message: string): AppError {
    return new AppError({
      code: ErrorCode.CONFLICT,
      statusCode: 409,
      message,
    });
  }

  static database(message: string, cause?: unknown): AppError {
    return new AppError({
      code: ErrorCode.DATABASE_ERROR,
      statusCode: 500,
      message,
      cause,
    });
  }

  static timeout(message: string, cause?: unknown): AppError {
    return new AppError({
      code: ErrorCode.TIMEOUT_ERROR,
      statusCode: 504,
      message,
      cause,
    });
  }

  static serviceUnavailable(message: string, cause?: unknown): AppError {
    return new AppError({
      code: ErrorCode.SERVICE_UNAVAILABLE,
      statusCode: 503,
      message,
      cause,
    });
  }

  static internal(message = 'An unexpected internal error occurred', cause?: unknown): AppError {
    return new AppError({
      code: ErrorCode.INTERNAL_ERROR,
      statusCode: 500,
      message,
      cause,
      isOperational: false,
    });
  }
}
