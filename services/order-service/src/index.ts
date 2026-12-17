import { randomUUID } from 'crypto';
import { z } from 'zod';
import { createMicroserviceApp, getServiceRequestId } from '@opsmemory/service-kit';

interface OrderRecord {
  id: string;
  userId: string;
  item: string;
  amountCents: number;
  paymentId: string;
  status: 'CONFIRMED';
  createdAt: string;
}

class DownstreamHttpError extends Error {
  public readonly statusCode: number;
  constructor(
    public readonly targetService: string,
    statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'DownstreamHttpError';
    this.statusCode = statusCode;
  }
}

const CreateOrderSchema = z.object({
  userId: z.string().min(1),
  item: z.string().min(1),
  amountCents: z.number().int().positive(),
});

const ORDERS = new Map<string, OrderRecord>();
const PORT = Number(process.env.PORT || 4102);
const USER_SERVICE_URL = process.env.USER_SERVICE_URL || 'http://user-service:4101';
const PAYMENT_SERVICE_URL = process.env.PAYMENT_SERVICE_URL || 'http://payment-service:4103';
const DOWNSTREAM_TIMEOUT_MS = Number(process.env.DOWNSTREAM_TIMEOUT_MS || 4000);
const NATURAL_CHAOS = process.env.NATURAL_CHAOS_ENABLED === 'true';

async function callDownstream<T>(
  serviceName: string,
  url: string,
  init: RequestInit,
): Promise<T> {
  const requestId = getServiceRequestId();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNSTREAM_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...(requestId ? { 'X-Request-Id': requestId } : {}),
        ...(init.headers || {}),
      },
      signal: controller.signal,
    });

    if (!response.ok) {
      const text = await response.text();
      throw new DownstreamHttpError(
        serviceName,
        502,
        `Downstream ${serviceName} responded with HTTP ${response.status}: ${text}`,
      );
    }

    return (await response.json()) as T;
  } catch (err) {
    if (err instanceof DownstreamHttpError) {
      throw err;
    }
    if (err instanceof Error && err.name === 'AbortError') {
      throw new DownstreamHttpError(
        serviceName,
        504,
        `Downstream ${serviceName} timed out after ${DOWNSTREAM_TIMEOUT_MS}ms`,
      );
    }
    throw new DownstreamHttpError(
      serviceName,
      502,
      `Downstream ${serviceName} connection failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    clearTimeout(timer);
  }
}

const { app, ctx } = createMicroserviceApp({
  serviceName: 'order-service',
  maxDbConnections: Number(process.env.DB_POOL_MAX || 12),
  naturalChaosEnabled: NATURAL_CHAOS,
  mountRoutes: (router, serviceCtx) => {
    router.get('/orders', async (_req, res, next) => {
      try {
        const orders = await serviceCtx.dbPool.withConnection(
          async () => Array.from(ORDERS.values()),
          15,
        );
        res.json({ orders });
      } catch (err) {
        next(err);
      }
    });

    router.get('/orders/:id', async (req, res, next) => {
      try {
        const orderId = req.params.id;
        if (!orderId) {
          res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Order ID is required' });
          return;
        }
        const order = await serviceCtx.dbPool.withConnection(
          async () => ORDERS.get(orderId),
          10,
        );
        if (!order) {
          res.status(404).json({ error: 'NOT_FOUND', message: `Order ${orderId} not found` });
          return;
        }
        res.json({ order });
      } catch (err) {
        next(err);
      }
    });

    router.post('/orders', async (req, res, next) => {
      try {
        const input = CreateOrderSchema.parse(req.body);
        const orderId = `ord-${randomUUID().slice(0, 8)}`;

        // 1. Simulate explicit downstream dependency outage if injected on order-service
        if (serviceCtx.faults.getFault('downstream_failure')) {
          throw new DownstreamHttpError(
            'payment-service',
            502,
            'Simulated downstream dependency failure calling payment-service',
          );
        }

        // 2. Verify user via User Service
        await callDownstream<{ user: { id: string } }>(
          'user-service',
          `${USER_SERVICE_URL}/users/${encodeURIComponent(input.userId)}`,
          { method: 'GET' },
        );

        // 3. Charge payment via Payment Service
        const paymentResult = await callDownstream<{ payment: { id: string } }>(
          'payment-service',
          `${PAYMENT_SERVICE_URL}/payments/charge`,
          {
            method: 'POST',
            body: JSON.stringify({
              orderId,
              userId: input.userId,
              amountCents: input.amountCents,
            }),
          },
        );

        // 4. Persist order in local pool
        const order = await serviceCtx.dbPool.withConnection(async () => {
          const record: OrderRecord = {
            id: orderId,
            userId: input.userId,
            item: input.item,
            amountCents: input.amountCents,
            paymentId: paymentResult.payment.id,
            status: 'CONFIRMED',
            createdAt: new Date().toISOString(),
          };
          if (ORDERS.size > 500) {
            const firstKey = ORDERS.keys().next().value;
            if (firstKey) ORDERS.delete(firstKey);
          }
          ORDERS.set(record.id, record);
          return record;
        }, 18);

        serviceCtx.logger.info('Order confirmed', {
          orderId: order.id,
          userId: order.userId,
          paymentId: order.paymentId,
        });

        res.status(201).json({ order });
      } catch (err) {
        if (err instanceof DownstreamHttpError) {
          serviceCtx.logger.error('Downstream service call failed during order creation', {
            downstreamService: err.targetService,
            statusCode: err.statusCode,
            error: err,
          });
        }
        next(err);
      }
    });
  },
});

const server = app.listen(PORT, () => {
  ctx.logger.info('order-service listening', {
    port: PORT,
    userServiceUrl: USER_SERVICE_URL,
    paymentServiceUrl: PAYMENT_SERVICE_URL,
  });
});

process.on('SIGTERM', () => {
  ctx.metrics.stopResourceSampling();
  ctx.faults.stopNaturalChaos();
  server.close(() => process.exit(0));
});
