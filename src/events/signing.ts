import { createHmac, timingSafeEqual } from 'node:crypto';

// How events are signed for their receiver (padel-admin), which checks it
// the same way:
//
//   X-Communications-Timestamp: unix seconds
//   X-Communications-Signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<body>">
//
// The timestamp is signed too, so the receiver can refuse old deliveries
// (padel-admin allows 5 minutes) and a captured request can't be replayed.
export const TIMESTAMP_HEADER = 'X-Communications-Timestamp';
export const SIGNATURE_HEADER = 'X-Communications-Signature';
export const TOLERANCE_SECONDS = 300;

export function signature(
  secret: string,
  timestamp: number,
  body: string,
): string {
  return (
    'sha256=' +
    createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')
  );
}

export function signedHeaders(
  secret: string,
  body: string,
  now = Date.now(),
): Record<string, string> {
  const timestamp = Math.floor(now / 1000);

  return {
    [TIMESTAMP_HEADER]: String(timestamp),
    [SIGNATURE_HEADER]: signature(secret, timestamp, body),
  };
}

// The receiver's side, for tests and as the reference for padel-admin's.
export function verifySigned(
  secret: string,
  body: string,
  timestamp: string | undefined,
  header: string | undefined,
  now = Date.now(),
): boolean {
  const seconds = Number(timestamp);
  if (!timestamp || !Number.isInteger(seconds) || !header) return false;
  if (Math.abs(now / 1000 - seconds) > TOLERANCE_SECONDS) return false;
  const expected = Buffer.from(signature(secret, seconds, body));
  const given = Buffer.from(header);

  return given.length === expected.length && timingSafeEqual(given, expected);
}
