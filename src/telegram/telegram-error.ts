// An error answer from the Bot API, and whether retrying could help.
//
// 429 (flood control, with retry_after) and Telegram's own outages are
// worth retrying. 403 means the customer blocked the bot (or never started
// it): the message fails, and the error starts with "Forbidden:", which the
// client reads as "unreachable on Telegram".
export class TelegramError extends Error {
  constructor(
    message: string,
    // The HTTP status; 0 when no answer arrived (network, timeout).
    readonly httpStatus: number,
  ) {
    super(message);
    this.name = 'TelegramError';
  }

  get transient(): boolean {
    return (
      this.httpStatus === 0 || this.httpStatus === 429 || this.httpStatus >= 500
    );
  }
}

interface ErrorBody {
  description?: string;
  error_code?: number;
}

export function telegramErrorFrom(
  httpStatus: number,
  body: unknown,
): TelegramError {
  const description = (body as ErrorBody | null)?.description;

  return new TelegramError(description ?? `HTTP ${httpStatus}`, httpStatus);
}
