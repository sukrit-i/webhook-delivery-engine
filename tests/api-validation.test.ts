import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool } from '../src/db/client.ts';
import { redis, webhookQueue } from '../src/queue/webhookQueue.ts';
import { app } from '../src/api/server.ts';

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  server = createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Test server did not bind a TCP port');
  }

  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });

  await webhookQueue.close();
  redis.disconnect();
  await closePool();
});

describe('API validation', () => {
  it('returns 400 when POST /events is missing Idempotency-Key', async () => {
    const response = await fetch(`${baseUrl}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        endpoint_id: '11111111-1111-4111-8111-111111111111',
        event_type: 'order.created',
        payload: { orderId: 'ord_123' },
      }),
    });

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error?: string };
    expect(body.error).toMatch(/Idempotency-Key/i);
  });

  it('returns 400 when POST /endpoints receives an invalid URL', async () => {
    const response = await fetch(`${baseUrl}/endpoints`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'not-a-url' }),
    });

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error?: string };
    expect(body.error).toBe('Validation failed');
  });

  it('returns 400 when GET /events/:id receives an invalid UUID', async () => {
    const response = await fetch(`${baseUrl}/events/not-a-uuid`);

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error?: string };
    expect(body.error).toBe('Validation failed');
  });
});
