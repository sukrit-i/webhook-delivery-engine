import { Queue } from 'bullmq';
import dotenv from 'dotenv';
import { Redis } from 'ioredis';

dotenv.config();

const redisUrl = process.env.REDIS_URL;

if (!redisUrl) {
  throw new Error('REDIS_URL is not set');
}

function parseMaxRetryAttempts(): number {
  const raw = process.env.MAX_RETRY_ATTEMPTS ?? '4';
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 4;
}

export const redis = new Redis(redisUrl, {
  maxRetriesPerRequest: null,
});

redis.on('error', (error) => {
  console.error('Redis connection error', error);
});

export type WebhookDeliveryJob = {
  eventId: string;
};

export const webhookQueue = new Queue<WebhookDeliveryJob>('webhook-deliveries', {
  connection: redis,
  defaultJobOptions: {
    attempts: parseMaxRetryAttempts(),
    backoff: { type: 'exponential', delay: 2000 },
    removeOnComplete: 1000,
    removeOnFail: false,
  },
});

export async function enqueueDelivery(eventId: string): Promise<void> {
  await webhookQueue.add('deliver', { eventId });
}
