import { isLastAttempt } from './queues.js';

describe('isLastAttempt', () => {
  it('is true on the attempt that uses up the attempts', () => {
    expect(isLastAttempt({ attemptsMade: 0, opts: { attempts: 5 } })).toBe(
      false,
    );
    expect(isLastAttempt({ attemptsMade: 4, opts: { attempts: 5 } })).toBe(
      true,
    );
    expect(isLastAttempt({ attemptsMade: 0, opts: {} })).toBe(true);
  });
});
