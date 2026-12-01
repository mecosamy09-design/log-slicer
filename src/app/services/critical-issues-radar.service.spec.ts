import { TestBed } from '@angular/core/testing';
import { describe, expect, it, beforeEach } from 'vitest';
import { CriticalIssuesRadarService } from './critical-issues-radar.service';
import { LogAnalyzerService } from './log-analyzer.service';
import { LogSanitizerService } from './log-sanitizer.service';
import { AiExplainerService } from './ai-explainer.service';
import { LogEntry } from '../models/log-entry.model';

describe('CriticalIssuesRadarService', () => {
  let service: CriticalIssuesRadarService;
  let sanitizer: LogSanitizerService;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        CriticalIssuesRadarService,
        LogAnalyzerService,
        LogSanitizerService,
        AiExplainerService,
      ],
    });
    service = TestBed.inject(CriticalIssuesRadarService);
    sanitizer = TestBed.inject(LogSanitizerService);
  });

  function makeEntry(partial: Partial<LogEntry> & Pick<LogEntry, 'level' | 'message'>): LogEntry {
    return {
      id: partial.id || 'entry-' + Math.random().toString(36).substring(2, 7),
      lineNumber: partial.lineNumber ?? 10,
      endLineNumber: partial.endLineNumber ?? 10,
      hasTimestamp: true,
      timestamp: partial.timestamp || '2026-11-30T10:00:00.000Z',
      service: partial.service || 'order-service',
      threadName: partial.threadName || 'http-exec-1',
      rawLines: partial.rawLines || [partial.message],
      hasDuration: false,
      isSql: false,
      isHttp: false,
      callType: 'NONE',
      isNoise: false,
      ...partial,
    };
  }

  it('records ERROR entries to Critical Issues File buffer with full metadata', () => {
    const errorEntry = makeEntry({
      id: 'err-1',
      level: 'ERROR',
      service: 'payment-service',
      traceId: 'trace-pay-99',
      message: 'java.net.ConnectException: Connection refused to payment-gateway:8443',
      rawLines: [
        'java.net.ConnectException: Connection refused to payment-gateway:8443',
        '\tat com.payment.GatewayClient.call(GatewayClient.java:55)',
      ],
    });

    service.ingestEntries([errorEntry], new Map());

    expect(service.totalCriticalIssues()).toBe(1);
    expect(service.unreadNotificationCount()).toBe(1);

    const record = service.issueRecords()[0];
    expect(record).toBeDefined();
    expect(record.service).toBe('payment-service');
    expect(record.level).toBe('ERROR');
    expect(record.traceId).toBe('trace-pay-99');
    expect(record.issueName).toBeDefined();
    expect(record.sanitizedMessage).toContain('Connection refused');
    expect(record.stackTrace).toContain('com.payment.GatewayClient');
    expect(record.isRead).toBe(false);
  });

  it('records high-signal WARN entries (HikariPool timeout) but ignores routine WARN', () => {
    const routineWarn = makeEntry({
      id: 'warn-routine',
      level: 'WARN',
      message: 'Calling deprecated API endpoint /v1/old',
    });

    const highSignalWarn = makeEntry({
      id: 'warn-hikari',
      level: 'WARN',
      message: 'HikariPool-1 - Connection pool exhausted, timeout waiting for connection',
    });

    service.ingestEntries([routineWarn, highSignalWarn], new Map());

    expect(service.totalCriticalIssues()).toBe(1);
    const rec = service.issueRecords()[0];
    expect(rec.sanitizedMessage).toContain('HikariPool-1');
  });

  it('manages unread state, marking as read and mark all as read', () => {
    const entry1 = makeEntry({ id: 'e1', level: 'ERROR', message: 'First error NullPointerException' });
    const entry2 = makeEntry({ id: 'e2', level: 'ERROR', message: 'Second error SQLException' });

    service.ingestEntries([entry1, entry2], new Map());
    expect(service.unreadNotificationCount()).toBe(2);

    const first = service.issueRecords()[0];
    service.markAsRead(first.issueId);
    expect(service.unreadNotificationCount()).toBe(1);

    service.markAllAsRead();
    expect(service.unreadNotificationCount()).toBe(0);
  });

  it('formats recorded file as .jsonl (NDJSON) and .log', () => {
    const entry = makeEntry({
      id: 'e-export',
      level: 'ERROR',
      service: 'order-service',
      message: 'Cannot process order: inventory unavailable',
    });

    service.ingestEntries([entry], new Map());

    const jsonl = service.getCriticalIssuesJsonlContent();
    expect(jsonl).toContain('order-service');
    expect(jsonl).toContain('Cannot process order');
    const parsed = JSON.parse(jsonl.trim());
    expect(parsed.service).toBe('order-service');

    const logText = service.getCriticalIssuesLogContent();
    expect(logText).toContain('CRITICAL ISSUES FILE BUFFER EXPORT');
    expect(logText).toContain('[ISSUE-1]');
    expect(logText).toContain('order-service');
  });

  it('handles inspectIssueFromFile and closeInspector', () => {
    const entry = makeEntry({ id: 'e-inspect', level: 'ERROR', message: 'Test error' });
    service.ingestEntries([entry], new Map());

    const rec = service.issueRecords()[0];
    service.inspectIssueFromFile(rec);

    expect(service.activeInspectorRecord()).toEqual({ ...rec, isRead: true });
    expect(service.unreadNotificationCount()).toBe(0);

    service.closeInspector();
    expect(service.activeInspectorRecord()).toBeNull();
  });

  it('loads issue record directly from issuesFile via openIssueFromFile', () => {
    const entry = makeEntry({
      id: 'e-open',
      level: 'ERROR',
      service: 'payment-gateway',
      message: 'Connection timed out connecting to payment host'
    });
    service.ingestEntries([entry], new Map());

    expect(service.issuesFile().length).toBe(1);
    const issueId = service.issuesFile()[0].issueId;

    const loaded = service.openIssueFromFile(issueId);
    expect(loaded).toBeTruthy();
    expect(loaded?.issueId).toBe(issueId);
    expect(loaded?.service).toBe('payment-gateway');
    expect(loaded?.isRead).toBe(true);
    expect(service.activeInspectorRecord()?.issueId).toBe(issueId);

    const nonExistent = service.openIssueFromFile('missing-id-999');
    expect(nonExistent).toBeNull();
  });

  it('clears all recorded issues and reset buffer', () => {
    const entry = makeEntry({ id: 'e-clear', level: 'ERROR', message: 'Test clear' });
    service.ingestEntries([entry], new Map());
    expect(service.totalCriticalIssues()).toBe(1);

    service.clearAll();
    expect(service.totalCriticalIssues()).toBe(0);
    expect(service.unreadNotificationCount()).toBe(0);
    expect(service.activeNotifications().length).toBe(0);
    expect(service.activeInspectorRecord()).toBeNull();
  });
});
