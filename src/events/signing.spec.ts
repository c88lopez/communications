import { signature, signedHeaders, verifySigned } from './signing.js';

const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);

describe('event signing', () => {
  it('signs the timestamp and the body', () => {
    const headers = signedHeaders('secret', '{"a":1}', NOW);
    const timestamp = headers['X-Communications-Timestamp'];
    expect(timestamp).toBe(String(NOW / 1000));
    expect(headers['X-Communications-Signature']).toBe(
      signature('secret', NOW / 1000, '{"a":1}'),
    );
    expect(headers['X-Communications-Signature']).toMatch(
      /^sha256=[0-9a-f]{64}$/,
    );
  });

  it('verifies what it signed', () => {
    const headers = signedHeaders('secret', 'body', NOW);
    expect(
      verifySigned(
        'secret',
        'body',
        headers['X-Communications-Timestamp'],
        headers['X-Communications-Signature'],
        NOW,
      ),
    ).toBe(true);
  });

  it('refuses another body, secret or timestamp', () => {
    const h = signedHeaders('secret', 'body', NOW);
    const ts = h['X-Communications-Timestamp'];
    const sig = h['X-Communications-Signature'];
    expect(verifySigned('secret', 'other', ts, sig, NOW)).toBe(false);
    expect(verifySigned('other', 'body', ts, sig, NOW)).toBe(false);
    expect(
      verifySigned('secret', 'body', String(Number(ts) + 1), sig, NOW),
    ).toBe(false);
    expect(verifySigned('secret', 'body', undefined, sig, NOW)).toBe(false);
    expect(verifySigned('secret', 'body', ts, undefined, NOW)).toBe(false);
  });

  it('refuses a delivery older or newer than 5 minutes', () => {
    const h = signedHeaders('secret', 'body', NOW);
    const ts = h['X-Communications-Timestamp'];
    const sig = h['X-Communications-Signature'];
    expect(verifySigned('secret', 'body', ts, sig, NOW + 299_000)).toBe(true);
    expect(verifySigned('secret', 'body', ts, sig, NOW + 301_000)).toBe(false);
    expect(verifySigned('secret', 'body', ts, sig, NOW - 301_000)).toBe(false);
  });
});
