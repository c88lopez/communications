import { randomBytes } from 'node:crypto';
import { openToken, sealToken } from './token-crypto.js';

const TOKEN = '123456789:fake-bot-secret-for-tests-only-0000';

describe('sealToken / openToken', () => {
  const key = randomBytes(32);

  it('opens what it sealed, which never shows the token', () => {
    const sealed = sealToken(TOKEN, key);
    expect(sealed).toMatch(/^v1\./);
    expect(sealed).not.toContain('fake-bot-secret');
    expect(openToken(sealed, key)).toBe(TOKEN);
    // A fresh IV every time.
    expect(sealToken(TOKEN, key)).not.toBe(sealed);
  });

  it('refuses another key, a changed value or another format', () => {
    const sealed = sealToken(TOKEN, key);
    expect(() => openToken(sealed, randomBytes(32))).toThrow();
    const parts = sealed.split('.');
    parts[3] = Buffer.from('tampered').toString('base64url');
    expect(() => openToken(parts.join('.'), key)).toThrow();
    expect(() => openToken(TOKEN, key)).toThrow('not a sealed token');
  });
});
