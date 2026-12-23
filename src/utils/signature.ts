import { createHmac } from 'node:crypto';

/**
 * Sign a webhook payload with HMAC-SHA256.
 * Returns the header value in the form `sha256=<hex>`.
 */
export function signPayload(payload: string | Buffer, secret: string): string {
  const digest = createHmac('sha256', secret).update(payload).digest('hex');
  return `sha256=${digest}`;
}
