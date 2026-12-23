import { randomBytes } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { query } from '../../db/client';
import { asyncHandler } from '../http';

const createEndpointSchema = z.object({
  url: z.httpUrl(),
  secret: z.string().min(1).optional(),
});

type EndpointRow = {
  id: string;
  url: string;
  secret: string;
  is_active: boolean;
  created_at: Date;
};

type EndpointListRow = Omit<EndpointRow, 'secret'>;

export const endpointsRouter = Router();

endpointsRouter.post(
  '/',
  asyncHandler(async (req, res) => {
    const body = createEndpointSchema.parse(req.body);
    const secret = body.secret ?? randomBytes(32).toString('hex');

    const result = await query<EndpointRow>(
      `INSERT INTO webhook_endpoints (url, secret)
       VALUES ($1, $2)
       RETURNING id, url, secret, is_active, created_at`,
      [body.url, secret],
    );

    const endpoint = result.rows[0];
    if (!endpoint) {
      throw new Error('Failed to create endpoint');
    }

    res.status(201).json(endpoint);
  }),
);

endpointsRouter.get(
  '/',
  asyncHandler(async (_req, res) => {
    const result = await query<EndpointListRow>(
      `SELECT id, url, is_active, created_at
       FROM webhook_endpoints
       ORDER BY created_at DESC`,
    );

    res.json(result.rows);
  }),
);
