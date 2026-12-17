import { randomUUID } from 'crypto';
import { z } from 'zod';
import { createMicroserviceApp } from '@opsmemory/service-kit';

interface PaymentRecord {
  id: string;
  orderId: string;
  userId: string;
  amountCents: number;
  status: 'AUTHORIZED';
  createdAt: string;
}

const ChargeSchema = z.object({
  orderId: z.string().min(1),
  userId: z.string().min(1),
  amountCents: z.number().int().positive(),
});

const PAYMENTS = new Map<string, PaymentRecord>();
const PORT = Number(process.env.PORT || 4103);
const NATURAL_CHAOS = process.env.NATURAL_CHAOS_ENABLED === 'true';

const { app, ctx } = createMicroserviceApp({
  serviceName: 'payment-service',
  maxDbConnections: Number(process.env.DB_POOL_MAX || 10),
  naturalChaosEnabled: NATURAL_CHAOS,
  mountRoutes: (router, serviceCtx) => {
    router.post('/payments/charge', async (req, res, next) => {
      try {
        const input = ChargeSchema.parse(req.body);
        const payment = await serviceCtx.dbPool.withConnection(async () => {
          const record: PaymentRecord = {
            id: `pay-${randomUUID().slice(0, 8)}`,
            orderId: input.orderId,
            userId: input.userId,
            amountCents: input.amountCents,
            status: 'AUTHORIZED',
            createdAt: new Date().toISOString(),
          };
          if (PAYMENTS.size > 500) {
            const firstKey = PAYMENTS.keys().next().value;
            if (firstKey) PAYMENTS.delete(firstKey);
          }
          PAYMENTS.set(record.id, record);
          return record;
        }, 25);

        serviceCtx.logger.info('Payment authorized', {
          paymentId: payment.id,
          orderId: payment.orderId,
          amountCents: payment.amountCents,
        });

        res.status(201).json({ payment });
      } catch (err) {
        next(err);
      }
    });

    router.get('/payments/:id', async (req, res, next) => {
      try {
        const paymentId = req.params.id;
        if (!paymentId) {
          res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Payment ID is required' });
          return;
        }
        const payment = await serviceCtx.dbPool.withConnection(
          async () => PAYMENTS.get(paymentId),
          10,
        );
        if (!payment) {
          res.status(404).json({ error: 'NOT_FOUND', message: `Payment ${paymentId} not found` });
          return;
        }
        res.json({ payment });
      } catch (err) {
        next(err);
      }
    });
  },
});

const server = app.listen(PORT, () => {
  ctx.logger.info('payment-service listening', { port: PORT });
});

process.on('SIGTERM', () => {
  ctx.metrics.stopResourceSampling();
  ctx.faults.stopNaturalChaos();
  server.close(() => process.exit(0));
});
