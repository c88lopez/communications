// An error answer from the Graph API, and whether retrying could help.
//
// Meta's codes: https://developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes
// Throttling and Meta's own outages are worth retrying; a bad number, a
// template that isn't approved, or a closed 24-hour window are not.
const TRANSIENT_CODES = new Set([
  1, // API unknown
  2, // API service: temporary
  4, // API too many calls
  80007, // rate limit (WABA)
  130429, // throughput reached
  131000, // something went wrong
  131016, // service unavailable
  131048, // spam rate limit
  131056, // pair rate limit: too many to one number
  133004, // server temporarily unavailable
]);

export class GraphError extends Error {
  constructor(
    message: string,
    // The HTTP status; 0 when no answer arrived (network, timeout).
    readonly httpStatus: number,
    readonly code?: number,
  ) {
    super(message);
    this.name = 'GraphError';
  }

  get transient(): boolean {
    if (this.httpStatus === 0 || this.httpStatus >= 500) return true;
    if (this.httpStatus === 429) return true;

    return this.code !== undefined && TRANSIENT_CODES.has(this.code);
  }
}

interface GraphErrorBody {
  error?: {
    message?: string;
    code?: number;
    error_subcode?: number;
    error_data?: { details?: string };
    error_user_msg?: string;
  };
}

// The error of a non-2xx answer. The message prefers what Meta wrote for
// people (a template's rejection reads better than "Invalid parameter").
export function graphErrorFrom(httpStatus: number, body: unknown): GraphError {
  const error = (body as GraphErrorBody | null)?.error;
  const message =
    error?.error_user_msg ??
    error?.error_data?.details ??
    error?.message ??
    `HTTP ${httpStatus}`;

  return new GraphError(message, httpStatus, error?.code);
}
