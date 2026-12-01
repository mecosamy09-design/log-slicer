import { describe, expect, it } from 'vitest';
import { LogEntry } from '../models/log-entry.model';
import { isCriticalForRadar, isHighSignalWarnEntry } from './critical-issue-radar';

function entry(partial: Partial<LogEntry> & Pick<LogEntry, 'level' | 'message'>): LogEntry {
  return {
    id: partial.id || 'e1',
    lineNumber: partial.lineNumber ?? 1,
    endLineNumber: partial.endLineNumber ?? 1,
    hasTimestamp: false,
    service: partial.service || 'svc',
    rawLines: partial.rawLines || [partial.message],
    hasDuration: false,
    isSql: false,
    isHttp: false,
    callType: 'NONE',
    isNoise: false,
    ...partial,
  };
}

describe('critical-issue-radar', () => {
  it('treats ERROR as critical', () => {
    expect(isCriticalForRadar(entry({ level: 'ERROR', message: 'boom' }))).toBe(true);
  });

  it('filters routine WARN and keeps high-signal WARN', () => {
    expect(isHighSignalWarnEntry(entry({ level: 'WARN', message: 'deprecated API usage' }))).toBe(false);
    expect(
      isHighSignalWarnEntry(entry({ level: 'WARN', message: 'Connection refused: inventory:8080' }))
    ).toBe(true);
  });
});