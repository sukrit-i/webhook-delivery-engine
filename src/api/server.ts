import path from 'node:path';
import dotenv from 'dotenv';
import express from 'express';
import { pool } from '../db/client';
import { redis } from '../queue/webhookQueue';
import { errorHandler } from './http';
import { dlqRouter } from './routes/dlq';
import { endpointsRouter } from './routes/endpoints';
import { eventsRouter } from './routes/events';

dotenv.config();

const app = express();
const port = Number.parseInt(process.env.PORT ?? '3000', 10);

app.use(express.json());

app.get('/health', async (_req, res) => {
  const checks = {
    postgres: false,
    redis: false,
  };

  try {
    await pool.query('SELECT 1');
    checks.postgres = true;
  } catch (error) {
    console.error('Postgres health check failed', error);
  }

  try {
    const pong = await pingRedis(2000);
    checks.redis = pong === 'PONG';
  } catch (error) {
    console.error('Redis health check failed', error);
  }

  const healthy = checks.postgres && checks.redis;
  res.status(healthy ? 200 : 503).json({
    status: healthy ? 'ok' : 'error',
    checks,
  });
});

app.use('/endpoints', endpointsRouter);
app.use('/events', eventsRouter);
app.use('/dlq', dlqRouter);

app.use(errorHandler);

if (isDirectRun()) {
  app.listen(port, () => {
    console.log(`API server listening on port ${port}`);
  });
}

export { app };

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }

  const entryName = path.basename(entry);
  return entryName === 'server.ts' || entryName === 'server.js';
}

async function pingRedis(timeoutMs: number): Promise<string> {
  let timeout: NodeJS.Timeout | undefined;

  try {
    return await Promise.race([
      redis.ping(),
      new Promise<string>((_resolve, reject) => {
        timeout = setTimeout(() => {
          reject(new Error(`Redis health check timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}
