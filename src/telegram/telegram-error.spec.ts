import { TelegramError, telegramErrorFrom } from './telegram-error.js';

describe('TelegramError', () => {
  it('retries flood control, outages and network failures only', () => {
    expect(new TelegramError('x', 429).transient).toBe(true);
    expect(new TelegramError('x', 502).transient).toBe(true);
    expect(new TelegramError('x', 0).transient).toBe(true);
    expect(new TelegramError('x', 403).transient).toBe(false);
    expect(new TelegramError('x', 400).transient).toBe(false);
  });

  it("keeps Telegram's description", () => {
    const err = telegramErrorFrom(403, {
      ok: false,
      error_code: 403,
      description: 'Forbidden: bot was blocked by the user',
    });
    expect(err.message).toBe('Forbidden: bot was blocked by the user');
    expect(err.httpStatus).toBe(403);
    expect(telegramErrorFrom(500, null).message).toBe('HTTP 500');
  });
});
