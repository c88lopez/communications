import { GraphError, graphErrorFrom } from './graph-error.js';

describe('GraphError', () => {
  it('retries network failures, 5xx and 429', () => {
    expect(new GraphError('x', 0).transient).toBe(true);
    expect(new GraphError('x', 503).transient).toBe(true);
    expect(new GraphError('x', 429).transient).toBe(true);
  });

  it("retries Meta's throttling codes", () => {
    expect(new GraphError('x', 400, 130429).transient).toBe(true);
    expect(new GraphError('x', 400, 131056).transient).toBe(true);
  });

  it("doesn't retry a bad request", () => {
    // Template doesn't exist, re-engagement (window closed), bad parameter.
    expect(new GraphError('x', 404, 132001).transient).toBe(false);
    expect(new GraphError('x', 400, 131047).transient).toBe(false);
    expect(new GraphError('x', 400, 100).transient).toBe(false);
    expect(new GraphError('x', 401).transient).toBe(false);
  });
});

describe('graphErrorFrom', () => {
  it('prefers the message Meta wrote for people', () => {
    const err = graphErrorFrom(400, {
      error: {
        message: 'Invalid parameter',
        code: 100,
        error_user_msg: 'El nombre ya existe',
      },
    });
    expect(err.message).toBe('El nombre ya existe');
    expect(err.code).toBe(100);
    expect(err.httpStatus).toBe(400);
  });

  it('falls back to the details, the message, then the status', () => {
    expect(
      graphErrorFrom(400, {
        error: { message: 'm', error_data: { details: 'd' } },
      }).message,
    ).toBe('d');
    expect(graphErrorFrom(400, { error: { message: 'm' } }).message).toBe('m');
    expect(graphErrorFrom(502, null).message).toBe('HTTP 502');
  });
});
