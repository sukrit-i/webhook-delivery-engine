import { Router } from 'express';
import { z } from 'zod';
import { query } from '../../db/client';
import { enqueueDelivery } from '../../queue/webhookQueue';
import { asyncHandler, HttpError } from '../http';

const eventIdSchema = z.uuid();

type EventRow = {
  id: string;
  idempotency_key: string;
  endpoint_id: string;
  event_type: string;
  payload: unknown;
  status: string;
  created_at: Date;
};

export const dlqRouter = Router();

dlqRouter.get(
  '/',
  asyncHandler(async (_req, res) => {
    const result = await query<EventRow>(
      `SELECT id, idempotency_key, endpoint_id, event_type, payload, status, created_at
       FROM events
       WHERE status = 'FAILED_DLQ'
       ORDER BY created_at DESC`,
    );

    res.json(result.rows);
  }),
);

dlqRouter.post(
  '/:id/replay',
  asyncHandler(async (req, res) => {
    const id = eventIdSchema.parse(req.params.id);

    const existingResult = await query<EventRow>(
      `SELECT id, idempotency_key, endpoint_id, event_type, payload, status, created_at
       FROM events
       WHERE id = $1`,
      [id],
    );
    const existing = existingResult.rows[0];
    if (!existing) {
      throw new HttpError(404, 'Event not found');
    }
    if (existing.status !== 'FAILED_DLQ') {
      throw new HttpError(409, 'Event is not in the dead-letter queue');
    }

    const updateResult = await query<EventRow>(
      `UPDATE events
       SET status = 'PENDING'
       WHERE id = $1 AND status = 'FAILED_DLQ'
       RETURNING id, idempotency_key, endpoint_id, event_type, payload, status, created_at`,
      [id],
    );
    const event = updateResult.rows[0];
    if (!event) {
      throw new HttpError(409, 'Event is not in the dead-letter queue');
    }

    await enqueueDelivery(event.id);
    res.status(202).json(event);
  }),
);
