import { randomUUID } from 'crypto';

const USER_SERVICE_URL = process.env.USER_SERVICE_URL || 'http://user-service:4101';
const ORDER_SERVICE_URL = process.env.ORDER_SERVICE_URL || 'http://order-service:4102';
const INTERVAL_MS = Number(process.env.TRAFFIC_INTERVAL_MS || 2000);

const SAMPLE_USERS = ['usr-1001', 'usr-1002', 'usr-1003'];
const SAMPLE_ITEMS = ['compute-node-xl', 'storage-ssd-1tb', 'gpu-worker-a10', 'postgres-ha-cluster'];

function logJson(level: 'info' | 'warn', message: string, meta?: Record<string, unknown>): void {
  process.stdout.write(
    `${JSON.stringify({
      timestamp: new Date().toISOString(),
      level,
      service: 'traffic-generator',
      message,
      ...meta,
    })}\n`,
  );
}

async function sendTrafficTick(): Promise<void> {
  const userId = SAMPLE_USERS[Math.floor(Math.random() * SAMPLE_USERS.length)] ?? 'usr-1001';
  const item = SAMPLE_ITEMS[Math.floor(Math.random() * SAMPLE_ITEMS.length)] ?? 'compute-node-xl';
  const requestId = randomUUID();

  try {
    const orderRes = await fetch(`${ORDER_SERVICE_URL}/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Request-Id': requestId,
      },
      body: JSON.stringify({
        userId,
        item,
        amountCents: 1500 + Math.floor(Math.random() * 8500),
      }),
      signal: AbortSignal.timeout(8000),
    });

    const userRes = await fetch(`${USER_SERVICE_URL}/users`, {
      headers: { 'X-Request-Id': randomUUID() },
      signal: AbortSignal.timeout(5000),
    });

    if (!orderRes.ok || !userRes.ok) {
      logJson('warn', 'Simulated traffic encountered non-2xx response', {
        requestId,
        orderStatus: orderRes.status,
        userStatus: userRes.status,
      });
    }
  } catch (err) {
    logJson('warn', 'Simulated traffic request error', {
      requestId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

logJson('info', 'Traffic generator started', {
  userServiceUrl: USER_SERVICE_URL,
  orderServiceUrl: ORDER_SERVICE_URL,
  intervalMs: INTERVAL_MS,
});

const timer = setInterval(() => {
  void sendTrafficTick();
}, INTERVAL_MS);

process.on('SIGTERM', () => {
  clearInterval(timer);
  logJson('info', 'Traffic generator stopped');
  process.exit(0);
});
