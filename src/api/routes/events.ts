import { Router } from 'express';
import { z } from 'zod';
import { query } from '../../db/client';
import { enqueueDelivery } from '../../queue/webhookQueue';
import { asyncHandler, HttpError, isPgUniqueViolation } from '../http';

const createEventSchema = z.object({
  endpoint_id: z.uuid(),
  event_type: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
});

const eventIdSchema = z.uuid();

type EndpointRow = {
  id: string;
  is_active: boolean;
};

type EventRow = {
  id: string;
  idempotency_key: string;
  endpoint_id: string;
  event_type: string;
  payload: unknown;
  status: string;
  created_at: Date;
};

type DeliveryAttemptRow = {
  id: string;
  event_id: string;
  attempt_number: number;
  http_status: number | null;
  response_body: string | null;
  latency_ms: number | null;
  error_message: string | null;
  attempted_at: Date;
};

export const eventsRouter = Router();

eventsRouter.post(
  '/',
  asyncHandler(async (req, res) => {
    const idempotencyKey = req.header('Idempotency-Key')?.trim();
    if (!idempotencyKey) {
      throw new HttpError(400, 'Idempotency-Key header is required');
    }

    const body = createEventSchema.parse(req.body);

    const endpointResult = await query<EndpointRow>(
      `SELECT id, is_active
       FROM webhook_endpoints
       WHERE id = $1`,
      [body.endpoint_id],
    );
    const endpoint = endpointResult.rows[0];
    if (!endpoint || !endpoint.is_active) {
      throw new HttpError(404, 'Endpoint not found');
    }

    try {
      const insertResult = await query<EventRow>(
        `INSERT INTO events (idempotency_key, endpoint_id, event_type, payload, status)
         VALUES ($1, $2, $3, $4, 'PENDING')
         RETURNING id, idempotency_key, endpoint_id, event_type, payload, status, created_at`,
        [idempotencyKey, body.endpoint_id, body.event_type, body.payload],
      );

      const event = insertResult.rows[0];
      if (!event) {
        throw new Error('Failed to create event');
      }

      await enqueueDelivery(event.id);
      res.status(202).json({ deduplicated: false, event });
    } catch (error) {
      if (!isPgUniqueViolation(error)) {
        throw error;
      }

      const existingResult = await query<EventRow>(
        `SELECT id, idempotency_key, endpoint_id, event_type, payload, status, created_at
         FROM events
         WHERE idempotency_key = $1`,
        [idempotencyKey],
      );
      const event = existingResult.rows[0];
      if (!event) {
        throw error;
      }

      res.status(200).json({ deduplicated: true, event });
    }
  }),
);

eventsRouter.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const id = eventIdSchema.parse(req.params.id);

    const eventResult = await query<EventRow>(
      `SELECT id, idempotency_key, endpoint_id, event_type, payload, status, created_at
       FROM events
       WHERE id = $1`,
      [id],
    );
    const event = eventResult.rows[0];
    if (!event) {
      throw new HttpError(404, 'Event not found');
    }

    const attemptsResult = await query<DeliveryAttemptRow>(
      `SELECT id, event_id, attempt_number, http_status, response_body, latency_ms, error_message, attempted_at
       FROM delivery_attempts
       WHERE event_id = $1
       ORDER BY attempt_number ASC`,
      [id],
    );

    res.json({
      event,
      delivery_attempts: attemptsResult.rows,
    });
  }),
);
