import { UnrecoverableError, Worker, type Job } from 'bullmq';
import dotenv from 'dotenv';
import { closePool, query } from '../db/client';
import {
  redis,
  webhookQueue,
  type WebhookDeliveryJob,
} from '../queue/webhookQueue';
import { signPayload } from '../utils/signature';

dotenv.config();

const QUEUE_NAME = 'webhook-deliveries';
const DEFAULT_ATTEMPTS = 4;
const DEFAULT_TIMEOUT_MS = 5000;
const RESPONSE_BODY_LIMIT = 1000;

type DeliveryTarget = {
  id: string;
  event_type: string;
  payload: unknown;
  status: string;
  url: string;
  secret: string;
};

function parseDeliveryTimeoutMs(): number {
  const raw = process.env.DELIVERY_TIMEOUT_MS ?? String(DEFAULT_TIMEOUT_MS);
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TIMEOUT_MS;
}

function truncateBody(body: string): string {
  return body.length > RESPONSE_BODY_LIMIT ? body.slice(0, RESPONSE_BODY_LIMIT) : body;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function recordAttempt(params: {
  eventId: string;
  attemptNumber: number;
  httpStatus: number | null;
  responseBody: string | null;
  latencyMs: number;
  errorMessage: string | null;
}): Promise<void> {
  await query(
    `INSERT INTO delivery_attempts (
       event_id, attempt_number, http_status, response_body, latency_ms, error_message
     ) VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      params.eventId,
      params.attemptNumber,
      params.httpStatus,
      params.responseBody,
      params.latencyMs,
      params.errorMessage,
    ],
  );
}

async function processDelivery(job: Job<WebhookDeliveryJob>): Promise<void> {
  const eventId = job.data.eventId;
  const attemptNumber = job.attemptsMade + 1;

  const result = await query<DeliveryTarget>(
    `SELECT e.id, e.event_type, e.payload, e.status, w.url, w.secret
     FROM events e
     INNER JOIN webhook_endpoints w ON w.id = e.endpoint_id
     WHERE e.id = $1`,
    [eventId],
  );

  const target = result.rows[0];
  if (!target) {
    console.error(`Event ${eventId} was not found; skipping delivery`);
    throw new UnrecoverableError(`Event ${eventId} was not found`);
  }

  const body = JSON.stringify(target.payload);
  const signature = signPayload(body, target.secret);
  const timeoutMs = parseDeliveryTimeoutMs();

  let httpStatus: number | null = null;
  let responseBody: string | null = null;
  let deliveryError: string | null = null;
  const startedAt = Date.now();

  try {
    const response = await fetch(target.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Webhook-Signature': signature,
        'X-Webhook-Event-Id': target.id,
        'X-Webhook-Event-Type': target.event_type,
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });

    httpStatus = response.status;
    responseBody = truncateBody(await response.text());

    if (!response.ok) {
      deliveryError = `Delivery failed with HTTP ${response.status}`;
    }
  } catch (error) {
    deliveryError = errorMessage(error);
  }

  const latencyMs = Date.now() - startedAt;

  await recordAttempt({
    eventId: target.id,
    attemptNumber,
    httpStatus,
    responseBody,
    latencyMs,
    errorMessage: deliveryError,
  });

  if (deliveryError === null && httpStatus !== null && httpStatus >= 200 && httpStatus < 300) {
    await query(`UPDATE events SET status = 'DELIVERED' WHERE id = $1`, [target.id]);
    return;
  }

  throw new Error(deliveryError ?? 'Delivery failed');
}

const worker = new Worker<WebhookDeliveryJob>(QUEUE_NAME, processDelivery, {
  connection: redis,
});

worker.on('failed', (job, error) => {
  void (async () => {
    if (!job) {
      console.error('Delivery job failed without job data', error);
      return;
    }

    const maxAttempts = job.opts.attempts ?? DEFAULT_ATTEMPTS;
    if (job.attemptsMade < maxAttempts) {
      console.error(
        `Delivery attempt ${job.attemptsMade}/${maxAttempts} failed for event ${job.data.eventId}: ${error.message}`,
      );
      return;
    }

    await query(`UPDATE events SET status = 'FAILED_DLQ' WHERE id = $1`, [job.data.eventId]);
    console.error(
      `Event ${job.data.eventId} moved to FAILED_DLQ after ${job.attemptsMade} attempts: ${error.message}`,
    );
  })().catch((handlerError: unknown) => {
    console.error('Failed to update DLQ status', handlerError);
  });
});

worker.on('error', (error) => {
  console.error('Worker error', error);
});

worker.on('ready', () => {
  console.log(`Worker listening on queue ${QUEUE_NAME}`);
});

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  console.log(`Received ${signal}; shutting down worker`);
  await worker.close();
  await webhookQueue.close();
  redis.disconnect();
  await closePool();
}

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});

process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});
