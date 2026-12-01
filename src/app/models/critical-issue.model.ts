import { LogLevel } from './log-entry.model';

export interface CriticalIssueRecord {
  issueId: string;
  issueName: string;
  fingerprint: string;
  exceptionType: string;
  timestamp: string;
  epochMs: number;
  level: LogLevel;
  service: string;
  traceId?: string;
  threadName?: string;
  entryId: string;
  lineNumber: number;
  sourceFile?: string;
  firstSeenMs: number;
  lastSeenMs: number;
  occurrences: number;
  message?: string;
  sampleMessage: string;
  sanitizedMessage: string;
  stackPreview?: string;
  stackTrace?: string;
  sanitizedPayload: string;
  isRead?: boolean;
}

export interface CriticalIssueNotification {
  notificationId: string;
  issueId: string;
  issueTitle: string;
  record: CriticalIssueRecord;
  isNewIssue: boolean;
  createdMs: number;
  isRead: boolean;
}

export type LiveStreamTransport = 'auto' | 'websocket' | 'sse' | 'http';

export type LiveStreamStatus = 'disconnected' | 'connecting' | 'connected' | 'paused' | 'error';
