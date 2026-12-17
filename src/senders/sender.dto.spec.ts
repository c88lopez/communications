import { senderInput } from './sender.dto.js';

const whatsapp = {
  phoneNumberId: '111',
  wabaId: '222',
  displayPhone: '+54 9 11 0000-0000',
};

describe('senderInput', () => {
  it('reads a sender without a channel as WhatsApp', () => {
    expect(senderInput.parse(whatsapp)).toEqual({
      channel: 'whatsapp',
      ...whatsapp,
      label: '',
    });
  });

  it("takes a Telegram bot's token, only in its format", () => {
    const botToken = '123456789:fake-bot-secret-for-tests-only-0000';
    expect(
      senderInput.parse({ channel: 'telegram', botToken, label: 'Bot' }),
    ).toEqual({ channel: 'telegram', botToken, label: 'Bot' });
    expect(
      senderInput.safeParse({ channel: 'telegram', botToken: 'nope' }).success,
    ).toBe(false);
    // A channel's fields don't make up for the other's.
    expect(
      senderInput.safeParse({ channel: 'telegram', ...whatsapp }).success,
    ).toBe(false);
    expect(senderInput.safeParse({ channel: 'sms' }).success).toBe(false);
  });
});
