import { describe, expect, it } from 'vitest';
import { AnalysisReport, LogEntry, LogLevel } from '../models/log-entry.model';
import { buildScopedErrorIndex, computeScopedErrors } from './scoped-error-filter';

let n = 0;
function entry(level: LogLevel, message: string, o: Partial<LogEntry> = {}): LogEntry {
  n++;
  return {
    id: 'e' + n, lineNumber: n, endLineNumber: n, hasTimestamp: false, level, service: 'svc', message,
    rawLines: [message], hasDuration: false, isSql: false, isHttp: false, callType: 'NONE', isNoise: false,
    parsedTimeMs: n * 1000, ...o,
  } as LogEntry;
}

function report(): AnalysisReport {
  const a = [
    entry('INFO', 'Loading supplierId=5544', { traceId: 't1', threadName: 'http-nio-9080-exec-12' }),
    entry('ERROR', 'Boom', { traceId: 't1', rawLines: ['Boom', 'com.x.BusinessException: errorId=E-77', '\tat a.b.C(C.java:1)'] }),
    entry('INFO', 'other', { traceId: 't2' }),
    entry('ERROR', 'Unrelated', { traceId: 't2' }),
  ];
  const b = [
    entry('ERROR', 'Direct supplier id 5544 failed', { traceId: 't3' }),
    entry('ERROR', 'Again errorId=E-77', { traceId: 't4' }),
  ];
  return {
    traces: [
      { traceId: 't1', entries: a.slice(0, 2) }, { traceId: 't2', entries: a.slice(2) },
      { traceId: 't3', entries: [b[0]] }, { traceId: 't4', entries: [b[1]] },
    ],
    untracedEntries: [],
  } as unknown as AnalysisReport;
}

describe('scoped error filter', () => {
  const idx = buildScopedErrorIndex(report());
  it('correlates errors by trace, direct match and shared errorId', () => {
    const r = computeScopedErrors(idx, { type: 'supplierId', value: 'supplierId: 5544', errorsOnly: true });
    expect(r.hits.map((h) => h.entry.message)).toEqual(['Boom', 'Direct supplier id 5544 failed', 'Again errorId=E-77']);
    expect(r.errorCount).toBe(3);
  });
  it('auto-detects thread and returns empty for unknown', () => {
    expect(computeScopedErrors(idx, { type: 'auto', value: 'http-nio-9080-exec-12', errorsOnly: true }).errorCount).toBe(2);
    expect(computeScopedErrors(idx, { type: 'auto', value: 'nope-zzz', errorsOnly: true }).hits).toEqual([]);
  });
  it('errorsOnly=false includes non-error matches', () => {
    const r = computeScopedErrors(idx, { type: 'traceId', value: 't1', errorsOnly: false });
    expect(r.hits.length).toBe(3); // info seed + trace error + errorId sibling
  });
});
