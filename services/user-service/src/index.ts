import { createMicroserviceApp } from '@opsmemory/service-kit';

interface UserRecord {
  id: string;
  email: string;
  name: string;
  tier: 'standard' | 'enterprise';
}

const USERS = new Map<string, UserRecord>([
  ['usr-1001', { id: 'usr-1001', email: 'alice@acme.io', name: 'Alice Chen', tier: 'enterprise' }],
  ['usr-1002', { id: 'usr-1002', email: 'bob@acme.io', name: 'Bob Patel', tier: 'standard' }],
  ['usr-1003', { id: 'usr-1003', email: 'carol@acme.io', name: 'Carol Diaz', tier: 'enterprise' }],
]);

const PORT = Number(process.env.PORT || 4101);
const NATURAL_CHAOS = process.env.NATURAL_CHAOS_ENABLED === 'true';

const { app, ctx } = createMicroserviceApp({
  serviceName: 'user-service',
  maxDbConnections: Number(process.env.DB_POOL_MAX || 12),
  naturalChaosEnabled: NATURAL_CHAOS,
  mountRoutes: (router, serviceCtx) => {
    router.get('/users', async (_req, res, next) => {
      try {
        const users = await serviceCtx.dbPool.withConnection(
          async () => Array.from(USERS.values()),
          15,
        );
        res.json({ users });
      } catch (err) {
        next(err);
      }
    });

    router.get('/users/:id', async (req, res, next) => {
      try {
        const userId = req.params.id;
        if (!userId) {
          res.status(400).json({ error: 'VALIDATION_ERROR', message: 'User ID is required' });
          return;
        }
        const user = await serviceCtx.dbPool.withConnection(
          async () => USERS.get(userId),
          12,
        );
        if (!user) {
          res.status(404).json({ error: 'NOT_FOUND', message: `User ${userId} not found` });
          return;
        }
        res.json({ user });
      } catch (err) {
        next(err);
      }
    });
  },
});

const server = app.listen(PORT, () => {
  ctx.logger.info('user-service listening', { port: PORT });
});

process.on('SIGTERM', () => {
  ctx.metrics.stopResourceSampling();
  ctx.faults.stopNaturalChaos();
  server.close(() => process.exit(0));
});
