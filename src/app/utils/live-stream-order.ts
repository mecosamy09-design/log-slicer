export interface NewestFirstFields {
  id?: string;
  parsedTimeMs?: number;
  lineNumber?: number;
}

/**
 * Newest-first ordering that stays deterministic when timestamps collide.
 * Multiline stack traces are already grouped into a single entry/row, so
 * sorting remains a pure reorder of atomic rows.
 */
export function compareNewestFirst(a: NewestFirstFields, b: NewestFirstFields): number {
  const aTime = a.parsedTimeMs;
  const bTime = b.parsedTimeMs;

  if (aTime !== undefined && bTime !== undefined && aTime !== bTime) {
    return bTime - aTime;
  }
  if (aTime !== undefined && bTime === undefined) return -1;
  if (aTime === undefined && bTime !== undefined) return 1;

  const aLine = a.lineNumber ?? 0;
  const bLine = b.lineNumber ?? 0;
  if (aLine !== bLine) return bLine - aLine;

  return (b.id ?? '').localeCompare(a.id ?? '');
}

export function sortNewestFirst<T extends NewestFirstFields>(rows: readonly T[]): T[] {
  return [...rows].sort(compareNewestFirst);
}
