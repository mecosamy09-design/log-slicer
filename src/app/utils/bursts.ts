import { LogEntry } from '../models/log-entry.model';

const MAX_GAP_MS = 1000;
const MAX_GAP_LINES = 5;

/** Splits repeats of one call into runs that happened close together */
export function splitIntoBursts(entries: LogEntry[]): LogEntry[][] {
  const bursts: LogEntry[][] = [];
  for (const entry of entries) {
    const current = bursts[bursts.length - 1];
    const previous = current?.[current.length - 1];
    const close =
      previous &&
      (entry.parsedTimeMs !== undefined && previous.parsedTimeMs !== undefined
        ? entry.parsedTimeMs - previous.parsedTimeMs <= MAX_GAP_MS
        : entry.lineNumber - previous.endLineNumber <= MAX_GAP_LINES);
    if (close) current.push(entry);
    else bursts.push([entry]);
  }
  return bursts;
}
