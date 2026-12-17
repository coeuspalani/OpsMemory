import { AsyncLocalStorage } from 'async_hooks';

export interface ServiceLogContext {
  requestId: string;
}

const contextStore = new AsyncLocalStorage<ServiceLogContext>();

export function runWithServiceContext<T>(ctx: ServiceLogContext, fn: () => T): T {
  return contextStore.run(ctx, fn);
}

export function getServiceRequestId(): string | undefined {
  return contextStore.getStore()?.requestId;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export class ServiceLogger {
  constructor(
    private readonly serviceName: string,
    private readonly environment: string = process.env.NODE_ENV || 'simulation',
  ) {}

  private emit(level: LogLevel, message: string, meta?: Record<string, unknown>): void {
    const requestId = getServiceRequestId();
    const payload: Record<string, unknown> = {
      timestamp: new Date().toISOString(),
      level,
      service: this.serviceName,
      environment: this.environment,
      message,
      ...(requestId ? { requestId } : {}),
    };

    if (meta) {
      for (const [key, value] of Object.entries(meta)) {
        if (key === 'error' && value instanceof Error) {
          payload.error = { name: value.name, message: value.message };
        } else if (value !== undefined) {
          payload[key] = value;
        }
      }
    }

    const line = JSON.stringify(payload);
    if (level === 'error' || level === 'warn') {
      process.stderr.write(`${line}\n`);
    } else {
      process.stdout.write(`${line}\n`);
    }
  }

  info(message: string, meta?: Record<string, unknown>): void {
    this.emit('info', message, meta);
  }

  warn(message: string, meta?: Record<string, unknown>): void {
    this.emit('warn', message, meta);
  }

  error(message: string, meta?: Record<string, unknown>): void {
    this.emit('error', message, meta);
  }
}
