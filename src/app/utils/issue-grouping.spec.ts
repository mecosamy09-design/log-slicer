import { describe, expect, it } from 'vitest';
import { LogEntry, Trace } from '../models/log-entry.model';
import {
  computeIssueFingerprint,
  groupErrorEntries,
  normalizeErrorMessage,
  normalizeStackFrame,
} from './issue-grouping';

function makeEntry(overrides: Partial<LogEntry>): LogEntry {
  const msg = overrides.message ?? 'Error occurred';
  return {
    id: overrides.id ?? 'entry-1',
    lineNumber: overrides.lineNumber ?? 1,
    endLineNumber: overrides.endLineNumber ?? 1,
    hasTimestamp: overrides.hasTimestamp ?? true,
    timestamp: overrides.timestamp ?? '2026-11-18T14:10:02.180Z',
    parsedTimeMs: overrides.parsedTimeMs ?? 1795011002180,
    level: overrides.level ?? 'ERROR',
    service: overrides.service ?? 'be-api',
    sourceFile: overrides.sourceFile ?? 'be-api.log',
    traceId: overrides.traceId ?? 'trace-1',
    threadName: overrides.threadName ?? 'http-nio-8080-exec-15',
    logger: overrides.logger ?? 'com.fawry.b2b.service.BranchService',
    message: msg,
    rawLines: overrides.rawLines ?? [msg],
    hasDuration: false,
    isSql: false,
    isHttp: false,
    callType: 'NONE',
    isNoise: false,
  };
}

describe('Sentry-style Issue Grouping & Fingerprinting Engine', () => {
  describe('normalizeErrorMessage', () => {
    it('strips dynamic IDs, UUIDs, timestamps, IPs, durations, and numbers while keeping HTTP status and errorId', () => {
      const m1 = normalizeErrorMessage(
        '2026-11-18T14:10:02.180Z Request failed with status 500 for orderId: ORD-9912 supplier Id 5544 beId -7 uuid 550e8400-e29b-41d4-a716-446655440000 from 10.100.80.72:9080 in 245ms (errorId=E-77)'
      );
      const m2 = normalizeErrorMessage(
        '2026-11-19T09:30:11.999Z Request failed with status 500 for orderId: ORD-1024 supplier Id 9981 beId -42 uuid a12b3400-e29b-41d4-a716-446655449999 from 10.100.80.99:9080 in 812ms (errorId=E-77)'
      );
      expect(m1).toBe(m2);
      expect(m1).toContain('status 500');
      expect(m1).toContain('errorId=E-77');
      expect(m1).not.toContain('ORD-9912');
      expect(m1).not.toContain('5544');
      expect(m1).not.toContain('10.100.80.72');
    });

    it('keeps different errorIds distinct', () => {
      const m1 = normalizeErrorMessage('Payment rejected errorId=E-77 for userId=101');
      const m2 = normalizeErrorMessage('Payment rejected errorId=E-88 for userId=101');
      expect(m1).not.toBe(m2);
    });
  });

  describe('normalizeStackFrame', () => {
    it('strips dynamic Spring CGLIB and Hibernate proxy hashes from frames', () => {
      const f1 = normalizeStackFrame(
        'at com.fawry.b2b.service.BranchService$$EnhancerBySpringCGLIB$$9a8b7c6d.findActiveBranch(BranchService.java:142)'
      );
      const f2 = normalizeStackFrame(
        'at com.fawry.b2b.service.BranchService$$EnhancerBySpringCGLIB$$11223344.findActiveBranch(BranchService.java:142)'
      );
      expect(f1).toBe('com.fawry.b2b.service.BranchService.findActiveBranch(BranchService.java:142)');
      expect(f1).toBe(f2);
    });
  });

  describe('computeIssueFingerprint & groupErrorEntries', () => {
    it('extracts deepest Caused by exception class and top application frame', () => {
      const e1 = makeEntry({
        id: 'err-1',
        traceId: 'trace-a',
        threadName: 'http-nio-8080-exec-15',
        parsedTimeMs: 1000,
        timestamp: '2026-11-18T14:10:02.180Z',
        message: 'Failed to lookup active entity -7',
        rawLines: [
          '2026-11-18 14:10:02.180 ERROR [be-api,trace-a,sp1,true] 88412 --- [http-nio-8080-exec-15] com.fawry.b2b.service.BranchService : Failed to lookup active entity -7',
          'com.fawry.b2b.exception.EntityNotFoundException: Entity -7 is flagged as archived or inactive',
          '\tat org.springframework.web.method.support.InvocableHandlerMethod.doInvoke(InvocableHandlerMethod.java:207)',
          '\tat com.fawry.b2b.service.BranchService.findActiveBranch(BranchService.java:142)',
          'Caused by: com.fawry.common.exception.RecordInactiveException: DB record -7 status=0 inactive for supplier Id 5544',
          '\tat com.fawry.b2b.repository.BranchRepository.checkActiveStatus(BranchRepository.java:89)',
          '\tat com.fawry.b2b.service.BranchService.findActiveBranch(BranchService.java:138)',
        ],
      });

      const e2 = makeEntry({
        id: 'err-2',
        traceId: 'trace-b',
        threadName: 'http-nio-8080-exec-22',
        parsedTimeMs: 2500,
        timestamp: '2026-11-18T14:12:05.500Z',
        message: 'Failed to lookup active entity -19',
        rawLines: [
          '2026-11-18 14:12:05.500 ERROR [be-api,trace-b,sp2,true] 88412 --- [http-nio-8080-exec-22] com.fawry.b2b.service.BranchService : Failed to lookup active entity -19',
          'com.fawry.b2b.exception.EntityNotFoundException: Entity -19 is flagged as archived or inactive',
          '\tat org.springframework.web.method.support.InvocableHandlerMethod.doInvoke(InvocableHandlerMethod.java:207)',
          '\tat com.fawry.b2b.service.BranchService.findActiveBranch(BranchService.java:142)',
          'Caused by: com.fawry.common.exception.RecordInactiveException: DB record -19 status=0 inactive for supplier Id 8821',
          '\tat com.fawry.b2b.repository.BranchRepository.checkActiveStatus(BranchRepository.java:89)',
          '\tat com.fawry.b2b.service.BranchService.findActiveBranch(BranchService.java:138)',
        ],
      });

      const fp1 = computeIssueFingerprint(e1);
      const fp2 = computeIssueFingerprint(e2);

      expect(fp1.exceptionType).toBe('RecordInactiveException');
      expect(fp1.topFrame).toBe(
        'com.fawry.b2b.repository.BranchRepository.checkActiveStatus(BranchRepository.java:89)'
      );
      expect(fp1.fingerprint).toBe(fp2.fingerprint);
      expect(fp1.issueId).toBe(fp2.issueId);

      const traces: Trace[] = [
        { traceId: 'trace-a', entries: [e1] } as unknown as Trace,
        { traceId: 'trace-b', entries: [e2] } as unknown as Trace,
      ];

      const groups = groupErrorEntries(traces);
      expect(groups.length).toBe(1);
      expect(groups[0].occurrences).toBe(2);
      expect(groups[0].exceptionType).toBe('RecordInactiveException');
      expect(groups[0].traceIds).toEqual(['trace-a', 'trace-b']);
      expect(groups[0].threadNames).toEqual([
        'http-nio-8080-exec-15',
        'http-nio-8080-exec-22',
      ]);
      expect(groups[0].services).toEqual(['be-api']);
      expect(groups[0].firstSeen).toBe('2026-11-18T14:10:02.180Z');
      expect(groups[0].lastSeen).toBe('2026-11-18T14:12:05.500Z');
      expect(e1.issueId).toBe(groups[0].id);
      expect(e2.issueId).toBe(groups[0].id);
    });

    it('groups logger-based ERROR entries without stack traces by logger + normalized message', () => {
      const e1 = makeEntry({
        id: 'ord-1',
        service: 'Ordering',
        traceId: 'trace-101',
        logger: 'com.fawry.ordering.filter.ExceptionLoggingFilter',
        message: 'Request failed with status 500 for orderId: ORD-9912',
      });
      const e2 = makeEntry({
        id: 'ord-2',
        service: 'Ordering',
        traceId: 'trace-102',
        logger: 'com.fawry.ordering.filter.ExceptionLoggingFilter',
        message: 'Request failed with status 500 for orderId: ORD-10550',
      });
      const e3 = makeEntry({
        id: 'ord-3',
        service: 'Ordering',
        traceId: 'trace-103',
        logger: 'com.fawry.ordering.service.PaymentGatewayClient',
        message: 'SocketTimeoutException: Connect timed out after 5000ms to 10.20.30.40:8443',
      });

      const groups = groupErrorEntries([e1, e2, e3]);
      expect(groups.length).toBe(2);
      expect(groups[0].occurrences).toBe(2);
      expect(groups[0].traceIds).toEqual(['trace-101', 'trace-102']);
      expect(groups[1].occurrences).toBe(1);
      expect(groups[1].exceptionType).toBe('SocketTimeoutException');
    });
  });
});
