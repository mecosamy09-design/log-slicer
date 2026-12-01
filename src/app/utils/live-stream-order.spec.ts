import { describe, expect, it } from 'vitest';
import { compareNewestFirst, sortNewestFirst } from './live-stream-order';

describe('live-stream-order', () => {
  it('sorts newest timestamps first and falls back to arrival order', () => {
    const rows = [
      { id: 'old', parsedTimeMs: 100, lineNumber: 1 },
      { id: 'new', parsedTimeMs: 300, lineNumber: 3 },
      { id: 'mid', parsedTimeMs: 200, lineNumber: 2 },
      { id: 'no-ts-older', lineNumber: 4 },
      { id: 'no-ts-newer', lineNumber: 5 },
    ];

    expect(sortNewestFirst(rows).map((row) => row.id)).toEqual([
      'new',
      'mid',
      'old',
      'no-ts-newer',
      'no-ts-older',
    ]);
  });

  it('keeps equal timestamps deterministic by later arrival first', () => {
    const rows = [
      { id: 'a', parsedTimeMs: 100, lineNumber: 10 },
      { id: 'b', parsedTimeMs: 100, lineNumber: 12 },
      { id: 'c', parsedTimeMs: 100, lineNumber: 11 },
    ];

    expect(sortNewestFirst(rows).map((row) => row.id)).toEqual(['b', 'c', 'a']);
    expect(compareNewestFirst(rows[0], rows[0])).toBe(0);
  });
});
