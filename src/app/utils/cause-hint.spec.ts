import { describe, expect, it } from 'vitest';
import { causeHint } from './cause-hint';

describe('causeHint', () => {
  it('explains a refused connection', () => {
    expect(causeHint('ConnectException: Connection refused')?.meaning).toContain('accepting connections');
  });

  it('prefers the pool message over the generic timeout one', () => {
    expect(causeHint('Database timeout: pool exhausted')?.meaning).toContain('database connection');
  });

  it('stays silent for errors it does not recognise', () => {
    expect(causeHint('card declined')).toBeUndefined();
  });
});
