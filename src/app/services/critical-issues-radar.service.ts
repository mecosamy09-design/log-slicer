import { Injectable, Injector, computed, inject, signal } from '@angular/core';
import { MatSnackBar } from '@angular/material/snack-bar';
import {
  CriticalIssueNotification,
  CriticalIssueRecord,
} from '../models/critical-issue.model';
import { LogEntry, Trace } from '../models/log-entry.model';
import { isCriticalForRadar, stableIssueMetaForEntry } from '../utils/critical-issue-radar';
import { LogAnalyzerService } from './log-analyzer.service';
import { LogSanitizerService } from './log-sanitizer.service';
import { AiExplainerService } from './ai-explainer.service';
import { I18nService } from './i18n.service';

const LIVE_STREAM_FILE = 'live-stream.log';
const LIVE_ENTRY_ID_PREFIX = `${LIVE_STREAM_FILE}-`;

@Injectable({ providedIn: 'root' })
export class CriticalIssuesRadarService {
  private readonly injector = inject(Injector);
  private readonly sanitizer = inject(LogSanitizerService);
  private readonly ai = inject(AiExplainerService);
  private readonly i18n = inject(I18nService);
  private readonly snackBar = inject(MatSnackBar, { optional: true });

  /** Lazy resolve breaks DI cycle with LogAnalyzerService. */
  private get analyzer(): LogAnalyzerService {
    return this.injector.get(LogAnalyzerService);
  }

  private readonly records = signal<Map<string, CriticalIssueRecord>>(new Map());
  private readonly notifications = signal<CriticalIssueNotification[]>([]);
  private readonly processedEntryIds = new Set<string>();
  private notifCounter = 0;

  // Active issue open in the Critical Issue Inspector Modal / Drawer
  readonly activeInspectorRecord = signal<CriticalIssueRecord | null>(null);

  readonly issuesFile = computed<CriticalIssueRecord[]>(() => Array.from(this.records().values()));
  readonly issueRecords = this.issuesFile;
  readonly activeNotifications = computed(() => this.notifications());
  readonly totalCriticalIssues = computed(() => this.records().size);
  readonly totalIssuesCount = this.totalCriticalIssues;
  readonly unreadNotificationCount = computed(
    () => this.issueRecords().filter((r) => !r.isRead).length
  );
  readonly stripVisible = computed(() => this.notifications().length > 0);

  extractIssueName(entry: LogEntry, meta: ReturnType<typeof stableIssueMetaForEntry>): string {
    const raw = (entry.message + ' ' + (entry.rawLines?.[0] || '')).trim();

    // 1. Exception class + concise message
    const exMatch = raw.match(/([a-zA-Z0-9_.]+(?:Exception|Error|Failure|TimeoutException|SQLException))/i);
    if (exMatch && exMatch[1]) {
      const fullEx = exMatch[1];
      const simpleEx = fullEx.split('.').pop() || fullEx;
      const afterEx = raw.slice(raw.indexOf(fullEx) + fullEx.length).replace(/^[:\s\-]+/, '').trim();
      const conciseMsg = afterEx.split('\n')[0].replace(/\s+/g, ' ').slice(0, 50).trim();
      return conciseMsg ? `${simpleEx}: ${conciseMsg}` : simpleEx;
    }

    // 2. Database / datasource pool errors
    if (/hikari|datasource|connection pool|jdbc/i.test(raw)) {
      if (/timeout|timed out/i.test(raw)) return 'HikariPool Connection Timeout';
      if (/exhausted|pool exhausted/i.test(raw)) return 'Datasource Pool Exhausted';
      return 'Datasource Connection Failure';
    }

    // 3. Network / connection errors
    if (/connection refused/i.test(raw)) return 'Connection Refused';
    if (/connection reset|reset by peer/i.test(raw)) return 'Connection Reset by Peer';
    if (/broker unavailable/i.test(raw)) return 'Message Broker Unavailable';
    if (/socket timeout|read timed out/i.test(raw)) return 'Socket Read Timeout';

    // 4. Circuit breaker and status failures
    if (/circuit\s*breaker/i.test(raw)) return 'Circuit Breaker Open';
    const statusMatch = raw.match(/status\s*(?:code\s*)?([45]\d\d)/i);
    if (statusMatch) return `HTTP ${statusMatch[1]} Service Failure`;

    // 5. Fall back to meta.exceptionType if meaningful
    if (meta.exceptionType && meta.exceptionType !== 'Error' && meta.exceptionType !== 'LogError') {
      const summary = meta.normalizedMessage?.slice(0, 45).trim();
      return summary ? `${meta.exceptionType}: ${summary}` : meta.exceptionType;
    }

    // 6. Normalized summary of headline
    const cleanHeadline = meta.rawHeadline.replace(/^\[[A-Z]+\]\s*/i, '').replace(/\s+/g, ' ').trim();
    return cleanHeadline.length > 55 ? cleanHeadline.slice(0, 55) + '...' : cleanHeadline || `${entry.level} in ${entry.service}`;
  }

  ingestEntries(entries: LogEntry[], traceIdByEntryId: Map<string, string>): void {
    const map = new Map(this.records());
    const nextNotifs: CriticalIssueNotification[] = [...this.notifications()];
    const freshIssues: CriticalIssueRecord[] = [];
    let changed = false;

    for (const entry of entries) {
      if (this.processedEntryIds.has(entry.id)) continue;
      this.processedEntryIds.add(entry.id);
      if (!isCriticalForRadar(entry)) continue;

      const meta = stableIssueMetaForEntry(entry);
      const traceId = entry.traceId || traceIdByEntryId.get(entry.id);
      const now = Date.now();
      const issueTitle = this.extractIssueName(entry, meta);

      const formattedTimestamp = entry.timestamp || new Date(now).toISOString();
      const sanitizedMessage = this.sanitizer.sanitizeText(meta.rawHeadline).slice(0, 500);
      const stackPreview =
        entry.rawLines && entry.rawLines.length > 1
          ? this.sanitizer.sanitizeText(entry.rawLines.slice(0, 8).join('\n'))
          : undefined;
      const fullStackTrace =
        entry.rawLines && entry.rawLines.length > 1
          ? this.sanitizer.sanitizeText(entry.rawLines.slice(1).join('\n'))
          : undefined;
      const fullSanitizedPayload = this.sanitizer.sanitizeText(
        entry.rawLines ? entry.rawLines.join('\n') : entry.message
      );

      const existing = map.get(meta.issueId);
      if (existing) {
        const updated: CriticalIssueRecord = {
          ...existing,
          issueName: existing.issueName || issueTitle,
          lastSeenMs: now,
          timestamp: formattedTimestamp,
          occurrences: existing.occurrences + 1,
          traceId: traceId || existing.traceId,
          threadName: entry.threadName || existing.threadName,
          entryId: entry.id,
          lineNumber: entry.lineNumber,
          sourceFile: entry.sourceFile || existing.sourceFile,
          message: sanitizedMessage,
          sanitizedMessage,
          stackPreview: stackPreview || existing.stackPreview,
          stackTrace: fullStackTrace || existing.stackTrace,
          sanitizedPayload: fullSanitizedPayload || existing.sanitizedPayload,
          isRead: false,
        };
        map.set(meta.issueId, updated);
        freshIssues.push(updated);
        nextNotifs.unshift({
          notificationId: `n-${++this.notifCounter}`,
          issueId: meta.issueId,
          issueTitle,
          record: updated,
          isNewIssue: false,
          createdMs: now,
          isRead: false,
        });
      } else {
        const created: CriticalIssueRecord = {
          issueId: meta.issueId,
          issueName: issueTitle,
          fingerprint: meta.fingerprint,
          exceptionType: meta.exceptionType,
          timestamp: formattedTimestamp,
          epochMs: now,
          level: entry.level,
          service: entry.service,
          traceId,
          threadName: entry.threadName,
          entryId: entry.id,
          lineNumber: entry.lineNumber,
          sourceFile: entry.sourceFile || LIVE_STREAM_FILE,
          firstSeenMs: now,
          lastSeenMs: now,
          occurrences: 1,
          message: sanitizedMessage,
          sampleMessage: meta.rawHeadline.slice(0, 300),
          sanitizedMessage,
          stackPreview,
          stackTrace: fullStackTrace,
          sanitizedPayload: fullSanitizedPayload,
          isRead: false,
        };
        map.set(meta.issueId, created);
        freshIssues.push(created);
        nextNotifs.unshift({
          notificationId: `n-${++this.notifCounter}`,
          issueId: meta.issueId,
          issueTitle,
          record: created,
          isNewIssue: true,
          createdMs: now,
          isRead: false,
        });
      }
      changed = true;
    }

    if (!changed) return;

    this.records.set(map);
    this.notifications.set(nextNotifs.slice(0, 25));
    // Loaded files are already listed in the Problems view; only live traffic needs a popup
    const latest = freshIssues[freshIssues.length - 1];
    if (latest?.entryId.startsWith(LIVE_ENTRY_ID_PREFIX)) {
      this.notifyIssueRecorded(latest);
    }
  }

  /**
   * Shows a slide-in Material notification with the issue name. Clicking its
   * action opens the exact record from the issues file in the inspector.
   */
  private notifyIssueRecorded(record: CriticalIssueRecord | undefined): void {
    if (!record || !this.snackBar) return;
    const ref = this.snackBar.open(
      `${this.i18n.t('newIssueRecorded')}: ${record.issueName}`,
      this.i18n.t('inspectIssue'),
      {
        duration: 6000,
        horizontalPosition: 'end',
        verticalPosition: 'bottom',
        panelClass: 'issue-live-toast',
      }
    );
    ref.onAction().subscribe(() => this.openIssueFromFile(record.issueId));
  }

  /**
   * Forgets processed live-stream entry IDs so a cleared/restarted stream can
   * capture fresh occurrences at replayed line numbers.
   */
  resetProcessedForLiveStream(): void {
    for (const id of Array.from(this.processedEntryIds)) {
      if (id.startsWith(LIVE_ENTRY_ID_PREFIX)) {
        this.processedEntryIds.delete(id);
      }
    }
  }

  markAsRead(issueId: string): void {
    const map = new Map(this.records());
    const rec = map.get(issueId);
    if (rec && !rec.isRead) {
      map.set(issueId, { ...rec, isRead: true });
      this.records.set(map);
    }
    this.notifications.update((notifs) =>
      notifs.map((n) => (n.issueId === issueId ? { ...n, isRead: true } : n))
    );
  }

  markAllAsRead(): void {
    const map = new Map(this.records());
    for (const [id, rec] of map.entries()) {
      map.set(id, { ...rec, isRead: true });
    }
    this.records.set(map);
    this.notifications.update((notifs) => notifs.map((n) => ({ ...n, isRead: true })));
  }

  clearNotifications(): void {
    this.notifications.set([]);
  }

  clearAll(): void {
    this.records.set(new Map());
    this.notifications.set([]);
    this.processedEntryIds.clear();
    this.activeInspectorRecord.set(null);
  }

  openIssueFromFile(issueId: string): CriticalIssueRecord | null {
    const record = this.records().get(issueId);
    if (record) {
      this.inspectIssueFromFile(record);
      return this.records().get(issueId) ?? { ...record, isRead: true };
    }
    return null;
  }

  inspectIssueFromFile(record: CriticalIssueRecord): void {
    this.markAsRead(record.issueId);
    record.isRead = true;
    this.activeInspectorRecord.set({ ...record, isRead: true });

    // Also sync with workspace trace explorer if matching trace exists:
    if (record.traceId && this.analyzer.report()) {
      const trace = this.analyzer.traceMap().get(record.traceId);
      if (trace) {
        this.analyzer.selectTrace(trace.traceId, record.lineNumber);
      }
    }
  }

  closeInspector(): void {
    this.activeInspectorRecord.set(null);
  }

  downloadIssuesJsonl(): void {
    const text = this.getCriticalIssuesJsonlContent();
    const blob = new Blob([text], {
      type: 'application/x-ndjson;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `logslicer-critical-issues-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.jsonl`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  getCriticalIssuesJsonlContent(): string {
    const lines = this.issueRecords().map((r) =>
      JSON.stringify({
        issueId: r.issueId,
        issueName: r.issueName,
        fingerprint: r.fingerprint,
        exceptionType: r.exceptionType,
        timestamp: r.timestamp,
        epochMs: r.epochMs,
        level: r.level,
        service: r.service,
        traceId: r.traceId,
        threadName: r.threadName,
        lineNumber: r.lineNumber,
        sourceFile: r.sourceFile,
        occurrences: r.occurrences,
        firstSeenMs: r.firstSeenMs,
        lastSeenMs: r.lastSeenMs,
        message: r.sanitizedMessage,
        stackTrace: r.stackTrace,
        sanitizedPayload: r.sanitizedPayload,
      })
    );
    return lines.join('\n') + (lines.length ? '\n' : '');
  }

  downloadIssuesLog(): void {
    const text = this.getCriticalIssuesLogContent();
    const blob = new Blob([text], {
      type: 'text/plain;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `logslicer-critical-issues-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.log`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  getCriticalIssuesLogContent(): string {
    const records = this.issueRecords();
    const dateStr = new Date().toISOString();
    const divider = '='.repeat(80);
    const subDivider = '-'.repeat(80);

    let out = `${divider}\nLOGSLICER CRITICAL ISSUES FILE BUFFER EXPORT\nGenerated: ${dateStr}\nTotal Issues Recorded: ${records.length}\n${divider}\n\n`;

    records.forEach((r, idx) => {
      out += `[ISSUE-${idx + 1}] ${r.timestamp} | ${r.level} | ${r.service}\n`;
      out += `ID: ${r.issueId}\n`;
      out += `Name: ${r.issueName}\n`;
      out += `Trace ID: ${r.traceId || 'N/A'} | Thread: ${r.threadName || 'N/A'} | Line: ${r.lineNumber}\n`;
      out += `Occurrences: ${r.occurrences} | Source File: ${r.sourceFile || 'live-stream.log'}\n`;
      out += `Message: ${r.sanitizedMessage}\n`;
      if (r.stackTrace) {
        out += `Stack Trace:\n${r.stackTrace}\n`;
      }
      if (r.sanitizedPayload) {
        out += `Sanitized Payload:\n${r.sanitizedPayload}\n`;
      }
      out += `${subDivider}\n\n`;
    });

    return out;
  }

  focusIssue(record: CriticalIssueRecord): void {
    this.markAsRead(record.issueId);
    this.analyzer.setActiveView('explorer');
    const traceId = record.traceId;
    if (traceId) {
      this.analyzer.selectTrace(traceId, record.lineNumber);
    }
    this.clearNotifications();
  }

  diagnoseIssue(record: CriticalIssueRecord): void {
    this.markAsRead(record.issueId);
    const report = this.analyzer.report();
    const matchedTrace = record.traceId && report ? this.analyzer.traceMap().get(record.traceId) : undefined;
    const matchedEntry = matchedTrace
      ? matchedTrace.entries.find((e) => e.id === record.entryId) ||
        matchedTrace.entries.find((e) => e.lineNumber === record.lineNumber)
      : undefined;

    if (matchedTrace && matchedEntry) {
      this.ai.openDiagnosisModal(matchedTrace, matchedEntry);
      this.analyzer.setActiveView('explorer');
      this.analyzer.selectTrace(matchedTrace.traceId, record.lineNumber);
      return;
    }

    if (matchedTrace) {
      this.ai.openDiagnosisModal(matchedTrace);
      this.analyzer.setActiveView('explorer');
      this.analyzer.selectTrace(matchedTrace.traceId, record.lineNumber);
      return;
    }

    // Build synthetic trace and entry for AI diagnosis so issue can always be diagnosed:
    const syntheticEntry: LogEntry = {
      id: record.entryId,
      lineNumber: record.lineNumber,
      endLineNumber: record.lineNumber,
      hasTimestamp: true,
      timestamp: record.timestamp,
      level: record.level,
      service: record.service,
      threadName: record.threadName,
      message: record.sanitizedMessage || record.sampleMessage,
      rawLines: record.sanitizedPayload ? record.sanitizedPayload.split(/\r?\n/) : [record.sampleMessage],
      hasDuration: false,
      isSql: false,
      isHttp: false,
      callType: 'NONE',
      isNoise: false,
      isRootCause: true,
      issueId: record.issueId,
    };

    const syntheticTrace: Trace = {
      traceId: record.traceId || record.issueId,
      durationMs: 0,
      logCount: 1,
      services: [record.service],
      serviceHops: [record.service],
      sourceFiles: [record.sourceFile || LIVE_STREAM_FILE],
      fileHops: [record.sourceFile || LIVE_STREAM_FILE],
      fileContributions: [],
      criticalCount: record.level === 'ERROR' || record.level === 'FATAL' ? 1 : 0,
      warningCount: record.level === 'WARN' ? 1 : 0,
      hasN1: false,
      n1Patterns: [],
      entries: [syntheticEntry],
      waterfallSteps: [],
    };

    this.ai.openDiagnosisModal(syntheticTrace, syntheticEntry);
  }

  resetProcessedForFullReanalyze(): void {
    this.processedEntryIds.clear();
  }

  static readonly LIVE_FILE_NAME = LIVE_STREAM_FILE;
}
