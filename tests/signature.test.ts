import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { signPayload } from '../src/utils/signature.ts';

const SIGNATURE_PATTERN = /^sha256=[0-9a-f]{64}$/;

describe('signPayload', () => {
  it('returns a deterministic sha256=<64 hex> HMAC', () => {
    const payload = '{"orderId":"ord_123","amount":42}';
    const secret = 'whsec_test_secret';
    const expected = `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;

    const first = signPayload(payload, secret);
    const second = signPayload(payload, secret);

    expect(first).toMatch(SIGNATURE_PATTERN);
    expect(first).toBe(expected);
    expect(second).toBe(first);
  });

  it('produces different signatures for different secrets', () => {
    const payload = '{"orderId":"ord_123"}';

    const first = signPayload(payload, 'secret-one');
    const second = signPayload(payload, 'secret-two');

    expect(first).toMatch(SIGNATURE_PATTERN);
    expect(second).toMatch(SIGNATURE_PATTERN);
    expect(first).not.toBe(second);
  });

  it('invalidates the signature when the payload is modified', () => {
    const secret = 'whsec_test_secret';
    const original = signPayload('{"amount":42}', secret);
    const modified = signPayload('{"amount":43}', secret);

    expect(original).toMatch(SIGNATURE_PATTERN);
    expect(modified).toMatch(SIGNATURE_PATTERN);
    expect(modified).not.toBe(original);
  });
});
