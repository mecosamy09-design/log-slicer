import {
  AnalysisReport,
  CallType,
  FileTraceContribution,
  IssueGroup,
  LogEntry,
  LogLevel,
  N1Pattern,
  NoiseFilterConfig,
  ReportSummary,
  Severity,
  Trace,
  WaterfallStep,
  WorkerRequest,
  WorkerResponse,
} from '../models/log-entry.model';
import {
  computeIssueFingerprint,
  groupErrorEntries,
  normalizeErrorMessage,
  normalizeStackFrame,
} from '../utils/issue-grouping';
import { tagRootCauses } from '../utils/root-cause';
import { splitIntoBursts } from '../utils/bursts';

export { computeIssueFingerprint, groupErrorEntries, normalizeErrorMessage, normalizeStackFrame };

// Cache parsed entries for instant live noise filtering without re-parsing text
let cachedRawEntries: LogEntry[] = [];
let cachedTotalLines = 0;
let cachedFileNames: string[] = [];

// Track emitted live entries so only fresh lines cross the worker boundary.
let liveSeenEntryIds = new Set<string>();
let liveSessionId = -1;

// Listen for messages from the main thread
if (typeof self !== 'undefined' && typeof self.addEventListener === 'function') {
  self.addEventListener('message', ({ data }: MessageEvent<WorkerRequest>) => {
    try {
      if (data.action === 'analyze' || data.action === 'analyzeLive') {
        const isLive = data.action === 'analyzeLive';
        let filesToProcess: { fileName: string; content: string }[] = [];
        if (data.rawFiles && data.rawFiles.length > 0) {
          filesToProcess = data.rawFiles;
        } else if (!isLive && data.rawText) {
          filesToProcess = [{ fileName: 'service.log', content: data.rawText }];
        }

        if (isLive && liveSessionId !== data.liveSessionId) {
          liveSeenEntryIds = new Set<string>();
          liveSessionId = data.liveSessionId;
        }

        const { report, rawEntries, totalLines, loadedFiles } = analyzeMultiFiles(
          filesToProcess,
          data.noiseConfig,
          data.n1Threshold ?? 5,
          (progress, linesProcessed, status) => {
            const progressMsg: WorkerResponse = {
              type: 'progress',
              progress,
              linesProcessed,
              currentStatus: status,
              live: isLive,
            };
            self.postMessage(progressMsg);
          }
        );

        cachedRawEntries = rawEntries;
        cachedTotalLines = totalLines;
        cachedFileNames = loadedFiles;

        if (isLive) {
          // Drop stale IDs when a stream is cleared/restarted so replayed
          // line numbers can be captured as fresh occurrences.
          const currentIds = new Set(rawEntries.map((entry) => entry.id));
          for (const id of liveSeenEntryIds) {
            if (!currentIds.has(id)) liveSeenEntryIds.delete(id);
          }

          const newEntries: LogEntry[] = [];
          for (const entry of rawEntries) {
            if (!liveSeenEntryIds.has(entry.id)) {
              liveSeenEntryIds.add(entry.id);
              newEntries.push(entry);
            }
          }

          const completeMsg: WorkerResponse = {
            type: 'complete',
            report,
            live: true,
            liveSessionId: data.liveSessionId,
            newEntries,
          };
          self.postMessage(completeMsg);
        } else {
          liveSeenEntryIds = new Set<string>();
          liveSessionId = -1;
          const completeMsg: WorkerResponse = {
            type: 'complete',
            report,
          };
          self.postMessage(completeMsg);
        }
      } else if (data.action === 'reFilter') {
        const report = reFilterCachedLogs(
          cachedRawEntries,
          cachedTotalLines,
          cachedFileNames,
          data.noiseConfig,
          data.n1Threshold ?? 5
        );
        const completeMsg: WorkerResponse = {
          type: 'complete',
          report,
        };
        self.postMessage(completeMsg);
      }
    } catch (err: unknown) {
      const errorMsg: WorkerResponse = {
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
      };
      self.postMessage(errorMsg);
    }
  });
}

// ==========================================
// PURE EXPORTED FUNCTIONS (FOR UNIT TESTING)
// ==========================================

export function analyzeLogs(
  rawText: string,
  noiseConfig: NoiseFilterConfig,
  n1Threshold = 5,
  onProgress?: (progress: number, linesProcessed: number, status: string) => void
): { report: AnalysisReport; rawEntries: LogEntry[]; totalLines: number } {
  const result = analyzeMultiFiles(
    [{ fileName: 'service.log', content: rawText }],
    noiseConfig,
    n1Threshold,
    onProgress
  );
  return {
    report: result.report,
    rawEntries: result.rawEntries,
    totalLines: result.totalLines,
  };
}

export function analyzeMultiFiles(
  files: { fileName: string; content: string }[],
  noiseConfig: NoiseFilterConfig,
  n1Threshold = 5,
  onProgress?: (progress: number, linesProcessed: number, status: string) => void
): { report: AnalysisReport; rawEntries: LogEntry[]; totalLines: number; loadedFiles: string[] } {
  const loadedFiles = files.map((f) => f.fileName);
  let totalLines = 0;
  const rawEntries: LogEntry[] = [];

  onProgress?.(5, 0, 'Parsing log files...');

  for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
    const file = files[fileIdx];
    const lines = file.content.split(/\r?\n/);
    totalLines += lines.length;

    const fileEntries = parseAndGroupLines(lines, file.fileName, (pct, _, status) => {
      const overallPct = Math.min(
        50,
        Math.floor(((fileIdx + pct / 100) / files.length) * 50)
      );
      onProgress?.(overallPct, totalLines, `[${file.fileName}] ${status}`);
    });

    for (const e of fileEntries) {
      rawEntries.push(e);
    }
  }

  onProgress?.(60, totalLines, 'Applying noise filtering & cross-file trace correlation...');

  const report = reFilterCachedLogs(rawEntries, totalLines, loadedFiles, noiseConfig, n1Threshold);
  onProgress?.(100, totalLines, 'Analysis complete');

  return { report, rawEntries, totalLines, loadedFiles };
}

export function parseAndGroupLines(
  lines: string[],
  sourceFileName = 'service.log',
  onProgress?: (progress: number, linesProcessed: number, status: string) => void
): LogEntry[] {
  const entries: LogEntry[] = [];
  let current: LogEntry | null = null;
  const total = lines.length;
  const progressStep = Math.max(5000, Math.floor(total / 10));

  for (let i = 0; i < total; i++) {
    const lineNum = i + 1;
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (i % progressStep === 0) {
      const pct = Math.min(50, 10 + Math.floor((i / total) * 40));
      onProgress?.(pct, i, `Parsing line ${i.toLocaleString()} of ${total.toLocaleString()}...`);
    }

    if (!trimmed) {
      if (current) {
        current.rawLines.push(rawLine);
        current.endLineNumber = lineNum;
      }
      continue;
    }

    // 1. Check if line is an indented continuation line or stack trace of current entry
    if (current && isContinuationLine(rawLine, trimmed, current)) {
      current.rawLines.push(rawLine);
      current.endLineNumber = lineNum;
      current.message += '\n' + trimmed;
      continue;
    }

    // 2. Try parsing as structured log entry (JSON, Access log, or Timestamped Plain text)
    const newEntry = tryParseNewLogEntry(rawLine, lineNum, sourceFileName);
    if (newEntry) {
      if (current) {
        entries.push(current);
      }
      current = newEntry;
    } else {
      // 3. Fallback: Parse as unformatted/arbitrary log entry without losing the line
      if (current) {
        entries.push(current);
      }
      current = createFallbackLogEntry(rawLine, lineNum, sourceFileName);
    }
  }

  if (current) {
    entries.push(current);
  }

  return entries;
}

export function isContinuationLine(
  rawLine: string,
  trimmed: string,
  prevEntry: LogEntry | null
): boolean {
  if (!prevEntry) return false;

  // Indented lines (stack traces, wrapped SQL, wrapped JSON)
  if (rawLine.startsWith(' ') || rawLine.startsWith('\t')) {
    return true;
  }

  // Unindented stack trace lines
  if (
    trimmed.startsWith('at ') ||
    trimmed.startsWith('Caused by:') ||
    trimmed.startsWith('Suppressed:') ||
    trimmed.startsWith('Traceback (most recent call last):') ||
    trimmed.startsWith('File "') ||
    trimmed.startsWith('... ') ||
    trimmed.startsWith('java.') ||
    trimmed.startsWith('javax.') ||
    trimmed.startsWith('jakarta.') ||
    trimmed.startsWith('org.springframework.') ||
    trimmed.startsWith('com.fasterxml.')
  ) {
    return true;
  }

  // Exception header printed on its own line, under the log line that reported it
  if (EXCEPTION_HEADER_RE.test(trimmed)) return true;

  // Final "KeyError: ..." line of a Python traceback
  if (PY_ERROR_LINE_RE.test(trimmed) && prevEntry.message.includes('Traceback (most recent call last)')) {
    return true;
  }

  // Go panic dump
  if (/^panic:/.test(prevEntry.message) && /^(goroutine \d+|\[signal |exit status|created by |[\w./*()-]+\(.*\)$)/.test(trimmed)) {
    return true;
  }

  // Multi-line SQL continuation clauses
  if (
    prevEntry.isSql &&
    !prevEntry.message.includes(';') &&
    /^(WHERE|AND|OR|ORDER\s+BY|GROUP\s+BY|HAVING|JOIN|LEFT\s+JOIN|RIGHT\s+JOIN|INNER\s+JOIN|VALUES|SET|FROM|LIMIT|OFFSET)\b/i.test(trimmed)
  ) {
    return true;
  }

  return false;
}

const EXCEPTION_HEADER_RE = /^(?:[a-z_][\w$]*\.)+[A-Z][\w$]*(?:Exception|Error|Throwable|Fault)(?:\$\w+)?(?::|$)/;
const PY_ERROR_LINE_RE = /^[A-Za-z_][\w.]*(?:Error|Exception|Exit|Interrupt|Warning)(?::|$)/;

function detectServiceFromFileName(fileName: string): string {
  // Strip any file extension (.log, .txt, .json, .out, .err, .stdout, etc.)
  const base = fileName.replace(/\.[^/.]+$/, '').trim();
  const clean = base.toLowerCase();
  if (clean === 'ordering' || clean === 'orders') return 'Ordering';
  if (clean.includes('be-api')) return 'be-api';
  if (clean.includes('b2b-product-api') || clean.includes('product-api')) return 'b2b-product-api';
  if (clean.includes('gateway')) return 'api-gateway';
  if (clean.includes('order')) return 'order-service';
  if (clean.includes('inventory')) return 'inventory-service';
  if (clean.includes('payment')) return 'payment-service';
  if (clean.includes('config')) return 'config-service';
  if (clean.includes('auth')) return 'auth-service';
  if (clean.includes('user')) return 'user-service';
  if (clean.includes('catalina') || clean.includes('tomcat')) return 'tomcat';
  if (clean.includes('nginx')) return 'nginx';
  if (clean.includes('apache')) return 'apache';
  return base || 'app-service';
}

export function tryParseNewLogEntry(
  rawLine: string,
  lineNum: number,
  sourceFileName = 'service.log'
): LogEntry | null {
  const trimmed = rawLine.trim();

  // 1. JSON Log Parsing
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const json = JSON.parse(trimmed);
      return parseJSONLogEntry(json, rawLine, lineNum, sourceFileName);
    } catch {
      // not valid JSON, proceed
    }
  }

  // 2. Apache / Nginx Combined Access Log Format
  const accessEntry = tryParseAccessLogEntry(rawLine, lineNum, sourceFileName);
  if (accessEntry) {
    return accessEntry;
  }

  // 3. Plain-Text (Timestamped or Level-First)
  return parsePlainTextLogEntry(rawLine, lineNum, sourceFileName);
}

function parseJSONLogEntry(
  json: Record<string, any>,
  rawLine: string,
  lineNum: number,
  sourceFileName: string
): LogEntry {
  // Timestamp
  const tsRaw = json['timestamp'] ?? json['@timestamp'] ?? json['time'] ?? json['ts'] ?? json['datetime'];
  let timestamp: string | undefined;
  let parsedTimeMs: number | undefined;
  let hasTimestamp = false;

  if (typeof tsRaw === 'string') {
    const d = new Date(tsRaw);
    if (!isNaN(d.getTime())) {
      timestamp = d.toISOString();
      parsedTimeMs = d.getTime();
      hasTimestamp = true;
    }
  } else if (typeof tsRaw === 'number') {
    let ms = tsRaw;
    if (tsRaw > 1e16) ms = tsRaw / 1e6;
    else if (tsRaw > 1e13) ms = tsRaw / 1e3;
    else if (tsRaw < 1e11) ms = tsRaw * 1000;
    parsedTimeMs = ms;
    timestamp = new Date(ms).toISOString();
    hasTimestamp = true;
  }

  // Level
  const lvlValue =
    json['level'] ?? json['severity'] ?? json['log_level'] ?? json['log.level'] ?? json['log']?.level ?? 'INFO';
  const level: LogLevel =
    typeof lvlValue === 'number' ? numericLogLevel(lvlValue) : sanitizeLogLevel(String(lvlValue));

  // Service
  let service = String(
    json['service']?.name ??
      json['service'] ??
      json['service_name'] ??
      json['service.name'] ??
      json['app'] ??
      json['appName'] ??
      json['application'] ??
      ''
  );
  if (!service || service === 'unknown') {
    service = detectServiceFromFileName(sourceFileName);
  }

  // Trace ID & Span ID
  let traceId =
    json['traceId'] ??
    json['trace_id'] ??
    json['traceID'] ??
    json['X-B3-TraceId'] ??
    json['trace.id'] ??
    json['requestId'] ??
    json['request_id'] ??
    json['reqId'] ??
    json['req_id'] ??
    json['reqID'] ??
    json['correlationId'] ??
    json['correlation_id'] ??
    json['x-request-id'] ??
    json['x_request_id'];
  let spanId = json['spanId'] ?? json['span_id'] ?? json['spanID'] ?? json['X-B3-SpanId'] ?? json['span.id'];

  const traceparent = json['traceparent'] ?? json['trace_parent'];
  if (traceparent && typeof traceparent === 'string') {
    const parts = traceparent.split('-');
    if (parts.length >= 3) {
      traceId = traceId ?? parts[1];
      spanId = spanId ?? parts[2];
    }
  }

  if (!traceId && json['mdc']) {
    traceId = json['mdc']['traceId'] ?? json['mdc']['trace_id'] ?? json['mdc']['requestId'] ?? json['mdc']['correlationId'];
    spanId = spanId ?? json['mdc']['spanId'];
  }

  // Message
  let message =
    json['message'] ?? json['msg'] ?? (typeof json['log'] === 'string' ? json['log'] : undefined) ?? json['body'] ?? '';
  if (!message) {
    if (json['sql'] || json['query']) {
      message = String(json['sql'] ?? json['query']);
    } else if (json['url'] || json['path']) {
      const method = json['method'] ?? json['http.method'] ?? 'GET';
      message = `${method} ${json['url'] ?? json['path']}`;
    } else {
      message = JSON.stringify(json);
    }
  }

  // Duration
  let durationMs: number | undefined;
  let hasDuration = false;
  const durRaw = json['duration'] ?? json['duration_ms'] ?? json['latency'] ?? json['latency_ms'] ?? json['elapsed'];
  if (typeof durRaw === 'number') {
    durationMs = durRaw;
    hasDuration = true;
  } else if (typeof durRaw === 'string') {
    const parsed = parseDurationString(durRaw);
    if (parsed !== undefined) {
      durationMs = parsed;
      hasDuration = true;
    }
  }

  const entry: LogEntry = {
    id: `${sourceFileName}-log-${lineNum}`,
    sourceFile: sourceFileName,
    lineNumber: lineNum,
    endLineNumber: lineNum,
    timestamp,
    parsedTimeMs,
    hasTimestamp,
    level,
    service,
    traceId: traceId ? String(traceId) : undefined,
    spanId: spanId ? String(spanId) : undefined,
    message: String(message),
    rawLines: [rawLine, ...jsonStackLines(json)],
    durationMs,
    hasDuration,
    isSql: false,
    isHttp: false,
    callType: 'NONE',
    isNoise: false,
  };

  enrichLogEntrySignatures(entry);
  return entry;
}

// Common Microservice & Web Log Patterns
const TS_ISO_RE = /^\[?(\d{4}[-/.]\d{2}[-/.]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\]?/;
const TS_DMY_RE = /^\[?(\d{1,2}[-/.]\d{1,2}[-/.]\d{4}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\]?/;
const TS_SYSLOG_RE = /^\[?((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+(?:\d{4}\s+)?\d{2}:\d{2}:\d{2}(?:[.,]\d+)?)\]?/;
const TS_TIME_ONLY_RE = /^\[?(\d{2}:\d{2}:\d{2}(?:[.,]\d+)?)\]?/;
const NGINX_APACHE_ACCESS_RE = /^(\S+)\s+\S+\s+\S+\s+\[(\d{1,2}\/[A-Za-z]{3}\/\d{4}:\d{2}:\d{2}:\d{2}(?:\s+[+-]\d{4})?)\]\s+"([A-Z]+)\s+([^"]+)\s+HTTP\/[0-9.]+"\s+(\d{3})\s+(\d+|-)(?:\s+"[^"]*"\s+"[^"]*")?(?:\s+([0-9.]+))?/;

const SLEUTH_MDC_RE = /\[([a-zA-Z0-9_\-.]+),([a-zA-Z0-9_-]*)(?:,([a-zA-Z0-9_-]*))?(?:,(true|false))?\]/;
const TRACEPARENT_KV_RE = /\btraceparent[:=]00-([a-fA-F0-9]{32})-([a-fA-F0-9]{16})-[a-fA-F0-9]{2}\b/i;
const CORRELATION_ID_RE = /\b(?:traceId|trace_id|traceID|trace\.id|X-B3-TraceId|requestId|request_id|reqId|req_id|reqID|X-Request-Id|X-Correlation-Id|correlationId|correlation_id|correlation_ID)[:=\s"']+([a-zA-Z0-9_\-.]+)\b/i;
const KV_SPAN_RE = /\b(?:spanId|span_id|spanID|span\.id|X-B3-SpanId)[:=\s"']+([a-zA-Z0-9_\-.]+)\b/i;
const KV_SERVICE_RE = /\b(?:service|service_name|service\.name|app|appName)[:=\s"']+([a-zA-Z0-9_\-.]+)\b/i;
const BRACKETED_UUID_RE = /\[([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\]/;
const LOG_LEVEL_RE = /\b(TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL|CRITICAL)\b/;
const DURATION_IN_MSG_RE = /\b(?:(?:duration|latency|elapsed|took)[:=\s]+|in\s+(?=[0-9.]+(?:ms|s|µs|ns)\b))([0-9.]+(?:ms|s|µs|ns)?)\b/i;
const SPRING_SEPARATOR_RE = /---\s+\[([^\]]*)\]\s+([^:]+):\s*(.*)/;
const ASYNC_ID_KV_RE = /\b(?:asyncId|async_id|async-id|asyncID|async_thread_id|asyncThreadId|async_task_id)[:=\s"']+([a-zA-Z0-9_\-.]+)\b/i;

interface ExtractedTimestamp {
  timestamp?: string;
  parsedTimeMs?: number;
  hasTimestamp: boolean;
  remainder: string;
}

/** Day first (19/11/2026, 03/12/2026 = 3 December) unless the second number can only be a day */
function parseDayMonthYear(raw: string): Date | undefined {
  const m = raw.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/);
  if (!m) return undefined;
  const [, a, b, year, hh, mm, ss, frac = '', zone = ''] = m;
  const monthFirst = +b > 12;
  const month = (monthFirst ? a : b).padStart(2, '0');
  const day = (monthFirst ? b : a).padStart(2, '0');
  const ms = frac.padEnd(3, '0').slice(0, 3);
  return new Date(`${year}-${month}-${day}T${hh}:${mm}:${ss}.${ms}${zone}`);
}

function extractTimestampAndRemainder(trimmed: string): ExtractedTimestamp | null {
  // 1. ISO format: 2026-11-19 14:22:01.123 or 2026/11/19 or 2026.11.19
  const isoM = trimmed.match(TS_ISO_RE);
  if (isoM) {
    const raw = isoM[1].replace(',', '.');
    const remainder = trimmed.slice(isoM[0].length).trim();
    const d = new Date(raw);
    const parsedTimeMs = !isNaN(d.getTime()) ? d.getTime() : undefined;
    return {
      timestamp: parsedTimeMs !== undefined ? d.toISOString() : undefined,
      parsedTimeMs,
      hasTimestamp: parsedTimeMs !== undefined,
      remainder,
    };
  }

  // 2. Day-first or Month-first: 19/11/2026 14:22:01 or 19-11-2026
  const dmyM = trimmed.match(TS_DMY_RE);
  if (dmyM) {
    const raw = dmyM[1].replace(',', '.');
    const remainder = trimmed.slice(dmyM[0].length).trim();
    const d = parseDayMonthYear(raw);
    const parsedTimeMs = d && !isNaN(d.getTime()) ? d.getTime() : undefined;
    return {
      timestamp: parsedTimeMs !== undefined ? d!.toISOString() : undefined,
      parsedTimeMs,
      hasTimestamp: parsedTimeMs !== undefined,
      remainder,
    };
  }

  // 3. Syslog BSD: Nov 19 14:22:01
  const sysM = trimmed.match(TS_SYSLOG_RE);
  if (sysM) {
    const raw = sysM[1].replace(',', '.');
    const remainder = trimmed.slice(sysM[0].length).trim();
    const parts = raw.split(/\s+/);
    const hasYear = parts.length >= 3 && /^\d{4}$/.test(parts[2]);
    const parseable = hasYear ? raw : `${parts[0]} ${parts[1]} ${new Date().getFullYear()} ${parts.slice(2).join(' ')}`;
    const d = new Date(parseable);
    const parsedTimeMs = !isNaN(d.getTime()) ? d.getTime() : undefined;
    return {
      timestamp: parsedTimeMs !== undefined ? d.toISOString() : undefined,
      parsedTimeMs,
      hasTimestamp: parsedTimeMs !== undefined,
      remainder,
    };
  }

  // 4. Time only: 14:22:01.123 or [14:22:01]
  const timeM = trimmed.match(TS_TIME_ONLY_RE);
  if (timeM) {
    const raw = timeM[1].replace(',', '.');
    const remainder = trimmed.slice(timeM[0].length).trim();
    const d = new Date(`2026-01-01T${raw}Z`);
    const parsedTimeMs = !isNaN(d.getTime()) ? d.getTime() : undefined;
    return {
      timestamp: parsedTimeMs !== undefined ? d.toISOString() : undefined,
      parsedTimeMs,
      hasTimestamp: parsedTimeMs !== undefined,
      remainder,
    };
  }

  // 5. Level first check: [INFO] 2026-11-19 14:22:01 ... or ERROR: ...
  const lvlFirstM = trimmed.match(/^\[?(TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL|CRITICAL)\]?[:\s-]+(.*)/i);
  if (lvlFirstM) {
    const rest = lvlFirstM[2].trim();
    const innerTs = extractTimestampAndRemainder(rest);
    if (innerTs) {
      return innerTs;
    }
    return {
      hasTimestamp: false,
      remainder: rest || trimmed,
    };
  }

  return null;
}

export function tryParseAccessLogEntry(
  rawLine: string,
  lineNum: number,
  sourceFileName: string
): LogEntry | null {
  const match = rawLine.match(NGINX_APACHE_ACCESS_RE);
  if (!match) return null;

  const clientIp = match[1];
  const rawDate = match[2];
  const method = match[3];
  const urlPath = match[4];
  const statusCode = parseInt(match[5], 10);
  const durSec = match[7] ? parseFloat(match[7]) : undefined;

  let timestamp: string | undefined;
  let parsedTimeMs: number | undefined;
  let hasTimestamp = false;

  const normalizedDate = rawDate.replace('/', ' ').replace('/', ' ').replace(':', ' ');
  const d = new Date(normalizedDate);
  if (!isNaN(d.getTime())) {
    timestamp = d.toISOString();
    parsedTimeMs = d.getTime();
    hasTimestamp = true;
  }

  let level: LogLevel = 'INFO';
  if (statusCode >= 500) level = 'ERROR';
  else if (statusCode >= 400) level = 'WARN';

  const durationMs = durSec !== undefined ? Math.round(durSec * 1000) : undefined;

  const entry: LogEntry = {
    id: `${sourceFileName}-access-${lineNum}`,
    sourceFile: sourceFileName,
    lineNumber: lineNum,
    endLineNumber: lineNum,
    timestamp,
    parsedTimeMs,
    hasTimestamp,
    level,
    service: detectServiceFromFileName(sourceFileName),
    message: `${method} ${urlPath} ${statusCode} (${clientIp})`,
    rawLines: [rawLine],
    durationMs,
    hasDuration: durationMs !== undefined,
    isSql: false,
    isHttp: true,
    callType: 'HTTP_CALL',
    isNoise: false,
  };

  enrichLogEntrySignatures(entry);
  return entry;
}

export function createFallbackLogEntry(
  rawLine: string,
  lineNum: number,
  sourceFileName: string
): LogEntry {
  const trimmed = rawLine.trim();

  // Infer level from text
  let level: LogLevel = 'INFO';
  const loose = detectLooseLevel(trimmed);
  const lvlMatch = trimmed.match(LOG_LEVEL_RE);
  if (loose) {
    level = loose;
  } else if (lvlMatch) {
    level = sanitizeLogLevel(lvlMatch[1]);
  } else if (/(?:Exception|Error)\b(?::|$)|\b(?:error|exception|failed|fatal)\b\s*:/i.test(trimmed) || /\b(?:failed to|unable to)\b/i.test(trimmed)) {
    level = 'ERROR';
  }

  // Infer Trace ID / Request ID
  let traceId: string | undefined;
  let spanId: string | undefined;
  const sleuthMatch = trimmed.match(SLEUTH_MDC_RE);
  if (sleuthMatch) {
    if (sleuthMatch[2]) traceId = sleuthMatch[2];
    if (sleuthMatch[3]) spanId = sleuthMatch[3];
  }
  if (!traceId) {
    const tpMatch = trimmed.match(TRACEPARENT_KV_RE);
    if (tpMatch) {
      traceId = tpMatch[1];
      spanId = tpMatch[2];
    } else {
      const kvT = trimmed.match(CORRELATION_ID_RE);
      if (kvT) {
        traceId = kvT[1];
      } else {
        const uuidM = trimmed.match(BRACKETED_UUID_RE);
        if (uuidM) {
          traceId = uuidM[1];
        }
      }
    }
  }

  // Duration
  let durationMs: number | undefined;
  let hasDuration = false;
  const durMatch = trimmed.match(DURATION_IN_MSG_RE);
  if (durMatch) {
    const parsed = parseDurationString(durMatch[1]);
    if (parsed !== undefined) {
      durationMs = parsed;
      hasDuration = true;
    }
  }

  const entry: LogEntry = {
    id: `${sourceFileName}-line-${lineNum}`,
    sourceFile: sourceFileName,
    lineNumber: lineNum,
    endLineNumber: lineNum,
    hasTimestamp: false,
    level,
    service: detectServiceFromFileName(sourceFileName),
    traceId,
    spanId,
    message: trimmed,
    rawLines: [rawLine],
    durationMs,
    hasDuration,
    isSql: false,
    isHttp: false,
    callType: 'NONE',
    isNoise: false,
  };

  enrichLogEntrySignatures(entry);
  return entry;
}

const LEADING_LEVEL_RE = /^(?:-\s+)?\[?(?:TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL|CRITICAL|SEVERE)\]?(?:\s*[-:|]\s*|\s+)/i;
/** "c.a.o.OrderService : text" or "app.views - ERROR - text"; never cuts at a colon inside the sentence */
const LOGGER_PREFIX_RE = /^((?:[\w$]+\.)+[\w$]+|[A-Z][\w$]*(?:Service|Controller|Client|Repository|Handler|Filter|Worker|Listener|Impl))\s*(?::|\s-)\s+(.*)$/;

function splitLoggerAndMessage(remainder: string): { logger?: string; message: string } {
  let text = remainder.replace(/^-\s+/, '').replace(LEADING_LEVEL_RE, '');
  // Skip bracketed context such as [service,trace,span] or [thread]
  text = text.replace(/^(?:\[[^\]]*\]\s*)+/, '');
  text = text.replace(/^(?:\d+\s+---\s+)/, '');
  const m = text.match(LOGGER_PREFIX_RE);
  if (m && !/(?:Exception|Error)$/.test(m[1])) {
    return { logger: m[1], message: m[2].replace(LEADING_LEVEL_RE, '').trim() || text };
  }
  return { message: text.trim() || remainder };
}

function parsePlainTextLogEntry(
  rawLine: string,
  lineNum: number,
  sourceFileName: string
): LogEntry | null {
  const trimmed = rawLine.trim();
  const tsInfo = extractTimestampAndRemainder(trimmed);
  if (!tsInfo) {
    return null;
  }

  const { timestamp, parsedTimeMs, hasTimestamp, remainder } = tsInfo;

  // Log Level
  let level: LogLevel = 'INFO';
  const lvlMatch = remainder.match(LOG_LEVEL_RE);
  const levelFirst = trimmed.match(/^\[?(TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL|CRITICAL)\]?/i);
  const loose = detectLooseLevel(remainder);
  if (loose) {
    level = loose;
  } else if (lvlMatch) {
    level = sanitizeLogLevel(lvlMatch[1]);
  } else if (levelFirst) {
    level = sanitizeLogLevel(levelFirst[1]);
  }

  // Service, TraceId, SpanId from Sleuth bracket
  let service = 'unknown';
  let traceId: string | undefined;
  let spanId: string | undefined;

  const sleuthMatch = remainder.match(SLEUTH_MDC_RE);
  if (sleuthMatch) {
    service = sleuthMatch[1];
    if (sleuthMatch[2]) traceId = sleuthMatch[2];
    if (sleuthMatch[3]) spanId = sleuthMatch[3];
  }

  if (!traceId) {
    const tpMatch = remainder.match(TRACEPARENT_KV_RE);
    if (tpMatch) {
      traceId = tpMatch[1];
      spanId = spanId ?? tpMatch[2];
    } else {
      const kvT = remainder.match(CORRELATION_ID_RE);
      if (kvT) {
        traceId = kvT[1];
      } else {
        const uuidM = remainder.match(BRACKETED_UUID_RE);
        if (uuidM) {
          traceId = uuidM[1];
        }
      }
    }
  }

  if (!spanId) {
    const kvS = remainder.match(KV_SPAN_RE);
    if (kvS) spanId = kvS[1];
  }

  if (service === 'unknown') {
    const kvSvc = remainder.match(KV_SERVICE_RE);
    if (kvSvc) {
      service = kvSvc[1];
    } else {
      service = detectServiceFromFileName(sourceFileName);
    }
  }

  // Message & Thread Name & Logger
  let message = remainder;
  let threadName: string | undefined;
  let logger: string | undefined;
  const springSep = remainder.match(SPRING_SEPARATOR_RE);
  if (springSep) {
    threadName = springSep[1]?.trim();
    logger = springSep[2]?.trim();
    message = springSep[3]?.trim() ?? remainder;
  } else {
    const split = splitLoggerAndMessage(remainder);
    logger = split.logger;
    message = split.message;
  }

  // Async ID Extraction (MDC key-value or thread or sub-span)
  let asyncId: string | undefined;
  const asyncMatch = remainder.match(ASYNC_ID_KV_RE);
  if (asyncMatch) {
    asyncId = asyncMatch[1];
  } else if (threadName && (threadName.includes('async') || threadName.includes('task') || threadName.includes('exec') || threadName.includes('pool'))) {
    asyncId = threadName;
  } else if (spanId && traceId && spanId !== traceId) {
    asyncId = spanId;
  }

  // Duration
  let durationMs: number | undefined;
  let hasDuration = false;
  const durMatch = message.match(DURATION_IN_MSG_RE);
  if (durMatch) {
    const parsed = parseDurationString(durMatch[1]);
    if (parsed !== undefined) {
      durationMs = parsed;
      hasDuration = true;
    }
  }

  const entry: LogEntry = {
    id: `${sourceFileName}-log-${lineNum}`,
    sourceFile: sourceFileName,
    lineNumber: lineNum,
    endLineNumber: lineNum,
    timestamp,
    parsedTimeMs,
    hasTimestamp,
    level,
    service,
    traceId,
    spanId,
    asyncId,
    threadName,
    logger,
    message,
    rawLines: [rawLine],
    durationMs,
    hasDuration,
    isSql: false,
    isHttp: false,
    callType: 'NONE',
    isNoise: false,
  };

  enrichLogEntrySignatures(entry);
  return entry;
}

/** Bunyan / Pino numeric levels */
function numericLogLevel(n: number): LogLevel {
  if (n >= 60) return 'FATAL';
  if (n >= 50) return 'ERROR';
  if (n >= 40) return 'WARN';
  if (n >= 30) return 'INFO';
  return n >= 20 ? 'DEBUG' : 'TRACE';
}

function jsonStackLines(json: Record<string, any>): string[] {
  const err = json['err'] ?? json['error'] ?? json['exception'];
  const stack = json['stack_trace'] ?? json['stacktrace'] ?? json['stack'] ?? err?.stack;
  if (typeof stack === 'string') return stack.split(/\r?\n/).filter((l) => l.trim());
  const text = typeof err === 'string' ? err : err?.message;
  return typeof text === 'string' ? [`Error: ${text}`] : [];
}

/** Level written as level=error, [error], SEVERE or panic: */
function detectLooseLevel(text: string): LogLevel | undefined {
  const m =
    text.match(/\b(?:level|lvl|severity)=["']?(trace|debug|info|warn(?:ing)?|error|fatal|critical)\b/i) ??
    text.match(/^\[(trace|debug|info|warn(?:ing)?|error|fatal|critical)\]/i);
  if (m) return sanitizeLogLevel(m[1]);
  if (/^SEVERE\b/.test(text)) return 'ERROR';
  if (/^panic:/.test(text)) return 'FATAL';
  return undefined;
}

function sanitizeLogLevel(val: string): LogLevel {
  val = val.toUpperCase();
  if (val === 'WARNING') return 'WARN';
  if (val === 'CRITICAL' || val === 'SEVERE') return 'ERROR';
  if (['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'].includes(val)) {
    return val as LogLevel;
  }
  return 'INFO';
}

function parseDurationString(s: string): number | undefined {
  s = s.trim();
  if (s.endsWith('ms')) return parseFloat(s);
  if (s.endsWith('s')) return parseFloat(s) * 1000;
  if (s.endsWith('µs') || s.endsWith('us')) return parseFloat(s) / 1000;
  if (s.endsWith('ns')) return parseFloat(s) / 1000000;
  const n = parseFloat(s);
  return isNaN(n) ? undefined : n;
}

// ==========================================
// SIGNATURE NORMALIZATION (SQL & HTTP)
// ==========================================

const SQL_PREFIX_RE = /(?:Hibernate:\s*|==>\s*Preparing:\s*|Executing\s+(?:prepared\s+)?SQL\s+statement\s*\[?|Executing\s+query:\s*|org\.hibernate\.SQL\s*:\s*|DEBUG\s+.*?\s+SQL\s*:\s*|sql\s*=\s*['"]?|query\s*=\s*['"]?)(.*)/i;
const SQL_DIRECT_RE = /^\s*(SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM|MERGE\s+INTO|CALL|EXEC)\b/i;
const SQL_STRING_LIT_RE = /'[^']*'/g;
const SQL_IN_CLAUSE_RE = /\bIN\s*\([^)]*\)/gi;
const SQL_HEX_LIT_RE = /\b0x[0-9a-f]+\b/gi;
const SQL_NUMBER_AFTER_OP_RE = /(=\s*|!=\s*|<>\s*|<=\s*|>=\s*|<\s*|>\s*|\bBETWEEN\s+|\bAND\s+|\bOR\s+|\bLIMIT\s+|\bOFFSET\s+|\bBY\s+|\bIS\s+)\b\d+(?:\.\d+)?\b/gi;
const SQL_NUMBER_AFTER_COMMA_RE = /(,\s*)\b\d+(?:\.\d+)?\b/g;
const SQL_NUMBER_IN_PAREN_RE = /(\(\s*)\b\d+(?:\.\d+)?\b/g;
const MULTI_WHITESPACE_RE = /\s+/g;

export function extractAndNormalizeSQL(msg: string): { signature: string; sample: string } | null {
  let rawSQL = '';

  const prefixMatch = msg.match(SQL_PREFIX_RE);
  if (prefixMatch && prefixMatch[1]) {
    rawSQL = prefixMatch[1].trim();
  } else if (SQL_DIRECT_RE.test(msg)) {
    rawSQL = msg.trim();
  } else {
    const lower = msg.toLowerCase();
    const shape = lower.match(/\b(?:select\s.+?\sfrom\s|insert\s+into\s|update\s+[\w.`"]+\s+set\s|delete\s+from\s)/);
    const earliest = shape?.index ?? -1;
    if (earliest >= 0) {
      rawSQL = msg.slice(earliest).trim();
    }
  }

  if (!rawSQL) return null;

  if (rawSQL.startsWith('[') && rawSQL.endsWith(']')) {
    rawSQL = rawSQL.slice(1, -1);
  } else if (rawSQL.startsWith('"') && rawSQL.endsWith('"')) {
    rawSQL = rawSQL.slice(1, -1);
  } else if (rawSQL.startsWith("'") && rawSQL.endsWith("'")) {
    rawSQL = rawSQL.slice(1, -1);
  }
  rawSQL = rawSQL.replace(/;$/, '').trim();

  const sample = rawSQL.replace(MULTI_WHITESPACE_RE, ' ');
  const signature = normalizeSQL(sample);
  return { signature, sample };
}

export function normalizeSQL(query: string): string {
  let q = query.replace(MULTI_WHITESPACE_RE, ' ').trim();

  q = q.replace(SQL_IN_CLAUSE_RE, 'IN (?)');
  q = q.replace(SQL_STRING_LIT_RE, "'?'");
  q = q.replace(SQL_HEX_LIT_RE, '?');

  q = q.replace(SQL_NUMBER_AFTER_OP_RE, (match) => {
    const numMatch = match.match(/\b\d+(?:\.\d+)?\b/);
    if (numMatch && numMatch.index !== undefined) {
      return match.slice(0, numMatch.index) + '?';
    }
    return match;
  });

  q = q.replace(SQL_NUMBER_AFTER_COMMA_RE, '$1?');
  q = q.replace(SQL_NUMBER_IN_PAREN_RE, '$1?');
  q = q.replace(/\bIN\s*\(\s*(?:\?\s*,\s*)*\?\s*\)/gi, 'IN (?)');

  return q.trim();
}

const HTTP_CALL_RE = /\b(GET|POST|PUT|DELETE|PATCH|HEAD)\s+((?:https?:\/\/|\/)[^\s"'<>\[\]]+)/i;
const SPRING_HTTP_SEND_RE = /HTTP\s+Request\s+send\s+URL\s*=>\s*\[?(https?:\/\/[^\s"'<>\[\]\)]+)\]?/i;
const SPRING_HTTP_RESP_RE = /HTTP\s+Response\s+code\s*:\s*(\d{3})/i;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const HEX_ID_RE = /\b[0-9a-f]{24,64}\b/gi;
const NUMERIC_PATH_SEGMENT_RE = /\/(\d+)(\/|$)/g;
const HTTP_TRAILER_RE = /\s+HTTP\/[0-9.]+$/i;

export function extractAndNormalizeHTTP(msg: string): { signature: string; sample: string } | null {
  const springSend = msg.match(SPRING_HTTP_SEND_RE);
  if (springSend) {
    const rawURL = springSend[1].replace(HTTP_TRAILER_RE, '').replace(/[;,."'\]>)]+$/, '');
    const sample = `HTTP Request send URL => ${rawURL}`;
    const signature = normalizeHTTP('CALL', rawURL);
    return { signature, sample };
  }

  const springResp = msg.match(SPRING_HTTP_RESP_RE);
  if (springResp) {
    const code = springResp[1];
    const sample = `HTTP Response code : ${code}`;
    return { signature: `HTTP Response ${code}`, sample };
  }

  const match = msg.match(HTTP_CALL_RE);
  if (!match) return null;

  const method = match[1].toUpperCase();
  let rawURL = match[2].replace(HTTP_TRAILER_RE, '').replace(/[;,."'\]>)]+$/, '');
  const sample = `${method} ${rawURL}`;
  const signature = normalizeHTTP(method, rawURL);

  return { signature, sample };
}

export function normalizeHTTP(method: string, rawURL: string): string {
  method = method.trim().toUpperCase();

  let baseURL = rawURL;
  let queryStr = '';

  const qIdx = rawURL.indexOf('?');
  if (qIdx >= 0) {
    baseURL = rawURL.slice(0, qIdx);
    queryStr = rawURL.slice(qIdx + 1);
  }

  baseURL = baseURL.replace(UUID_RE, '{id}');
  baseURL = baseURL.replace(HEX_ID_RE, '{id}');

  while (NUMERIC_PATH_SEGMENT_RE.test(baseURL)) {
    baseURL = baseURL.replace(NUMERIC_PATH_SEGMENT_RE, '/{id}$2');
  }

  let normalizedQuery = '';
  if (queryStr) {
    normalizedQuery =
      '?' +
      queryStr.replace(/([^&=]+)=([^&]*)/g, '$1={val}');
  }

  return `${method} ${baseURL}${normalizedQuery}`;
}

export function enrichLogEntrySignatures(entry: LogEntry): void {
  const http = extractAndNormalizeHTTP(entry.message);
  if (http) {
    entry.isHttp = true;
    entry.callType = 'HTTP_CALL';
    entry.normalizedSignature = http.signature;
    return;
  }

  const sql = extractAndNormalizeSQL(entry.message);
  if (sql) {
    entry.isSql = true;
    entry.callType = 'DB_QUERY';
    entry.normalizedSignature = sql.signature;
    return;
  }
}

// ==========================================
// NOISE FILTERING ENGINE
// ==========================================

const DEFAULT_HEALTH_PATTERNS = [
  /\b(GET|HEAD)\s+\/(actuator\/health|health|healthz|readyz|livez|metrics|prometheus)\b/i,
  /"(url|path|uri)"\s*:\s*"\/(actuator\/health|health|healthz|readyz|livez|metrics|prometheus)"/i,
  /\/(actuator\/health|health|healthz|readyz|livez|metrics|prometheus)\b.*HTTP\/\d/i,
];

const DEFAULT_CORS_PATTERNS = [
  /\bOPTIONS\s+\/[^\s]*/i,
  /"method"\s*:\s*"OPTIONS"/i,
  /\bHTTP\s+OPTIONS\b/i,
  /Completed\s+200\s+OK\s+for\s+OPTIONS\b/i,
];

const DEFAULT_AUTH_PATTERNS = [
  /\bFilterChainProxy\b/i,
  /\bSecurityContextPersistenceFilter\b/i,
  /\bSecured\s+(GET|POST|PUT|DELETE|PATCH|HEAD)\s+\//i,
  /\bJwtAuthenticationToken\b/i,
  /\bBearerTokenAuthenticationFilter\b/i,
  /\bAnonymousAuthenticationFilter\b/i,
  /\bSecurityContextHolder\b/i,
  /Set\s+SecurityContextHolder/i,
  /Cleared\s+SecurityContextHolder/i,
  /Authenticated\s+user\s+.*SecurityContext/i,
  /Authorized\s+filter\s+chain/i,
  /o\.s\.s\.w\.FilterChainProxy/i,
];

export function isLogNoise(
  entry: LogEntry,
  config: NoiseFilterConfig
): { isNoise: boolean; reason?: string } {
  const text = entry.message;
  const rawJoined = entry.rawLines.join(' ');

  if (config.healthAndMetrics) {
    for (const re of DEFAULT_HEALTH_PATTERNS) {
      if (re.test(text) || re.test(rawJoined)) {
        return { isNoise: true, reason: 'Health / Metrics Endpoint' };
      }
    }
  }

  if (config.corsPreflight) {
    for (const re of DEFAULT_CORS_PATTERNS) {
      if (re.test(text) || re.test(rawJoined)) {
        return { isNoise: true, reason: 'CORS Preflight OPTIONS' };
      }
    }
  }

  if (config.securityAndAuth) {
    for (const re of DEFAULT_AUTH_PATTERNS) {
      if (re.test(text) || re.test(rawJoined)) {
        return { isNoise: true, reason: 'Spring Security Filter Boilerplate' };
      }
    }
  }

  if (config.customIgnore && config.customIgnore.length > 0) {
    for (const pat of config.customIgnore) {
      const cleanPat = pat.trim();
      if (!cleanPat) continue;
      try {
        const re = new RegExp(cleanPat, 'i');
        if (re.test(text) || re.test(rawJoined)) {
          return { isNoise: true, reason: `Custom Rule: ${cleanPat}` };
        }
      } catch {
        // ignore invalid regex
      }
    }
  }

  return { isNoise: false };
}

// ==========================================
// TRACE RECONSTRUCTION & MULTI-FILE CORRELATION
// ==========================================

export function reFilterCachedLogs(
  entries: LogEntry[],
  totalLines: number,
  loadedFiles: string[],
  noiseConfig: NoiseFilterConfig,
  n1Threshold = 5
): AnalysisReport {
  let filteredNoiseLines = 0;
  let parsedActiveEntries = 0;

  const traceMap = new Map<string, LogEntry[]>();
  const untracedEntries: LogEntry[] = [];

  for (const entry of entries) {
    const noise = isLogNoise(entry, noiseConfig);
    entry.isNoise = noise.isNoise;
    entry.noiseReason = noise.reason;

    if (entry.isNoise) {
      filteredNoiseLines += (entry.endLineNumber - entry.lineNumber + 1);
      continue;
    }

    parsedActiveEntries++;

    if (entry.traceId) {
      let bucket = traceMap.get(entry.traceId);
      if (!bucket) {
        bucket = [];
        traceMap.set(entry.traceId, bucket);
      }
      bucket.push(entry);
    } else {
      untracedEntries.push(entry);
    }
  }

  const traces: Trace[] = [];
  const allN1Patterns: N1Pattern[] = [];
  let totalWastedMs = 0;

  for (const [traceId, traceEntries] of traceMap.entries()) {
    const trace = finalizeTraceLifecycle(traceId, traceEntries, n1Threshold);
    traces.push(trace);
    if (trace.hasN1) {
      for (const p of trace.n1Patterns) {
        allN1Patterns.push(p);
        totalWastedMs += p.wastedDurationMs;
      }
    }
  }

  // Group untraced entries into UNTRACED pseudo-trace(s) so ANY log file displays immediately
  if (untracedEntries.length > 0) {
    const untracedByFile = new Map<string, LogEntry[]>();
    for (const e of untracedEntries) {
      const key = e.sourceFile || 'service.log';
      let list = untracedByFile.get(key);
      if (!list) {
        list = [];
        untracedByFile.set(key, list);
      }
      list.push(e);
    }

    for (const [file, fEntries] of untracedByFile.entries()) {
      const pseudoTraceId = untracedByFile.size > 1 ? `UNTRACED (${file})` : 'UNTRACED';
      const untracedTrace = finalizeTraceLifecycle(pseudoTraceId, fEntries, n1Threshold);
      traces.push(untracedTrace);
      if (untracedTrace.hasN1) {
        for (const p of untracedTrace.n1Patterns) {
          allN1Patterns.push(p);
          totalWastedMs += p.wastedDurationMs;
        }
      }
    }
  }

  // Sort traces: if both traced requests and untraced exist, keep traced first, then sort by duration
  traces.sort((a, b) => {
    const aIsUntraced = a.traceId.startsWith('UNTRACED');
    const bIsUntraced = b.traceId.startsWith('UNTRACED');
    if (aIsUntraced !== bIsUntraced) {
      return aIsUntraced ? 1 : -1;
    }
    return b.durationMs - a.durationMs;
  });

  allN1Patterns.sort((a, b) => {
    if (a.severity !== b.severity) {
      return a.severity === 'CRITICAL' ? -1 : 1;
    }
    return b.count - a.count;
  });

  const slowestTraces = traces.slice(0, 10);
  const filteredPercentage = totalLines > 0 ? (filteredNoiseLines / totalLines) * 100 : 0;

  // Compute Sentry-style normalized Issue Grouping across all traces in the worker
  const issueGroups: IssueGroup[] = groupErrorEntries(traces, untracedEntries);
  const totalErrorEntries = issueGroups.reduce((acc, g) => acc + g.occurrences, 0);

  const summary: ReportSummary = {
    totalLinesProcessed: totalLines,
    parsedEntries: parsedActiveEntries,
    filteredNoiseLines,
    filteredPercentage: Math.round(filteredPercentage * 10) / 10,
    totalTraces: traces.length,
    untracedEntries: untracedEntries.length,
    n1PatternsCount: allN1Patterns.length,
    totalWastedMs: Math.round(totalWastedMs * 10) / 10,
    loadedFilesCount: loadedFiles.length,
    loadedFileNames: loadedFiles,
    totalErrorEntries,
    issueGroupsCount: issueGroups.length,
  };

  const indexedTraceMap: Record<string, Trace> = {};
  for (const t of traces) {
    indexedTraceMap[t.traceId] = t;
  }

  return {
    summary,
    n1Patterns: allN1Patterns,
    traces,
    traceMap: indexedTraceMap,
    slowestTraces,
    untracedEntries,
    loadedFiles,
    issueGroups,
  };
}

function timeRange(times: number[]): [number, number] {
  let min = times[0];
  let max = times[0];
  for (const t of times) {
    if (t < min) min = t;
    if (t > max) max = t;
  }
  return [min, max];
}

export function finalizeTraceLifecycle(
  traceId: string,
  entries: LogEntry[],
  n1Threshold: number
): Trace {
  // Sort chronologically
  entries.sort((a, b) => {
    if (a.parsedTimeMs !== undefined && b.parsedTimeMs !== undefined) {
      if (a.parsedTimeMs !== b.parsedTimeMs) {
        return a.parsedTimeMs - b.parsedTimeMs;
      }
    }
    return a.lineNumber - b.lineNumber;
  });

  // Calculate duration
  let startTime: string | undefined;
  let endTime: string | undefined;
  let durationMs = 0;

  const validTimes = entries.filter((e) => e.parsedTimeMs !== undefined).map((e) => e.parsedTimeMs!);
  if (validTimes.length > 0) {
    const [minT, maxT] = timeRange(validTimes);
    startTime = new Date(minT).toISOString();
    endTime = new Date(maxT).toISOString();
    durationMs = Math.max(0, maxT - minT);
  }

  // Services, hops, and source files
  const serviceSet = new Set<string>();
  const serviceHops: string[] = [];
  const sourceFileSet = new Set<string>();
  const fileHops: string[] = [];
  let lastHop = '';
  let lastFileHop = '';

  for (const e of entries) {
    const s = e.service || 'unknown';
    serviceSet.add(s);
    if (s !== lastHop) {
      serviceHops.push(s);
      lastHop = s;
    }

    const f = e.sourceFile || 'service.log';
    sourceFileSet.add(f);
    if (f !== lastFileHop) {
      fileHops.push(f);
      lastFileHop = f;
    }
  }

  // Error Classification: Earliest or deepest exception is ROOT CAUSE, subsequent are CASCADING
  const errorEntries = entries.filter(
    (e) => e.level === 'ERROR' || e.level === 'FATAL' || e.message.includes('Exception')
  );
  tagRootCauses(errorEntries, traceId.startsWith('UNTRACED'));

  // Detect N+1 patterns
  const n1Patterns = detectN1Patterns(traceId, entries, durationMs, n1Threshold);
  const criticalCount = n1Patterns.filter((p) => p.severity === 'CRITICAL').length;
  const warningCount = n1Patterns.filter((p) => p.severity === 'WARNING').length;

  // Build per-file contribution breakdown
  const fileContributions = buildFileContributions(entries, durationMs, n1Patterns);

  // Build Waterfall steps with Smart Loop & Repetitive Burst Folding
  const waterfallSteps = buildWaterfallWithFolding(entries, durationMs, n1Patterns);

  // Aggregate Async IDs and Thread Names
  const asyncIdSet = new Set<string>();
  const threadNameSet = new Set<string>();
  for (const e of entries) {
    if (e.asyncId) asyncIdSet.add(e.asyncId);
    if (e.threadName) threadNameSet.add(e.threadName);
  }

  return {
    traceId,
    entries,
    startTime,
    endTime,
    durationMs: Math.round(durationMs * 10) / 10,
    services: Array.from(serviceSet),
    serviceHops,
    sourceFiles: Array.from(sourceFileSet),
    fileHops,
    fileContributions,
    n1Patterns,
    hasN1: n1Patterns.length > 0,
    logCount: entries.length,
    waterfallSteps,
    criticalCount,
    warningCount,
    asyncIds: Array.from(asyncIdSet),
    threadNames: Array.from(threadNameSet),
  };
}

function buildFileContributions(
  entries: LogEntry[],
  totalDurationMs: number,
  n1Patterns: N1Pattern[]
): FileTraceContribution[] {
  const map = new Map<string, LogEntry[]>();

  for (const e of entries) {
    const fn = e.sourceFile || 'service.log';
    let list = map.get(fn);
    if (!list) {
      list = [];
      map.set(fn, list);
    }
    list.push(e);
  }

  const results: FileTraceContribution[] = [];

  for (const [fileName, fileEntries] of map.entries()) {
    const times = fileEntries.filter((e) => e.parsedTimeMs !== undefined).map((e) => e.parsedTimeMs!);
    let fileDuration = 0;
    let firstTs: string | undefined;
    let lastTs: string | undefined;

    if (times.length > 0) {
      const [minT, maxT] = timeRange(times);
      firstTs = new Date(minT).toISOString();
      lastTs = new Date(maxT).toISOString();
      fileDuration = Math.max(0, maxT - minT);
    }

    const safeTraceDur = Math.max(1, totalDurationMs);
    const pct = Math.min(100, Math.round((fileDuration / safeTraceDur) * 100));

    // Check if any N+1 calls occurred in this file
    const fileLineSet = new Set(fileEntries.map((e) => e.lineNumber));
    let fileN1Count = 0;
    for (const pat of n1Patterns) {
      const matched = pat.lineNumbers.filter((l) => fileLineSet.has(l));
      if (matched.length >= 3) {
        fileN1Count++;
      }
    }

    const service = fileEntries[0]?.service || 'unknown';

    results.push({
      fileName,
      service,
      logCount: fileEntries.length,
      firstTimestamp: firstTs,
      lastTimestamp: lastTs,
      durationMs: Math.round(fileDuration * 10) / 10,
      percentageOfTrace: pct,
      hasN1: fileN1Count > 0,
      n1Count: fileN1Count,
      firstLineNumber: fileEntries[0].lineNumber,
      lastLineNumber: fileEntries[fileEntries.length - 1].lineNumber,
    });
  }

  results.sort((a, b) => b.durationMs - a.durationMs);
  return results;
}

export function detectN1Patterns(
  traceId: string,
  entries: LogEntry[],
  traceDurationMs: number,
  threshold: number
): N1Pattern[] {
  const groups = new Map<
    string,
    {
      signature: string;
      callType: CallType;
      service: string;
      sample: string;
      entries: LogEntry[];
      lineNumbers: number[];
      loggedDurationSum: number;
    }
  >();

  for (const e of entries) {
    // A response line is the other half of a call already counted
    if (!e.normalizedSignature || e.normalizedSignature.startsWith('HTTP Response')) continue;
    const key = `${e.callType}::${e.normalizedSignature}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        signature: e.normalizedSignature,
        callType: e.callType,
        service: e.service,
        sample: e.message,
        entries: [],
        lineNumbers: [],
        loggedDurationSum: 0,
      };
      groups.set(key, g);
    }
    g.entries.push(e);
    g.lineNumbers.push(e.lineNumber);
    if (e.hasDuration && e.durationMs) {
      g.loggedDurationSum += e.durationMs;
    }
  }

  const patterns: N1Pattern[] = [];

  const candidates = Array.from(groups.values()).flatMap((g) =>
    traceId.startsWith('UNTRACED')
      ? splitIntoBursts(g.entries).map((burst) => ({
          ...g,
          sample: burst[0].message,
          entries: burst,
          lineNumbers: burst.map((e) => e.lineNumber),
          loggedDurationSum: burst.reduce((sum, e) => sum + (e.durationMs ?? 0), 0),
        }))
      : [g]
  );

  for (const g of candidates) {
    const count = g.entries.length;
    if (count < threshold) continue;

    const severity: Severity = count >= 15 ? 'CRITICAL' : 'WARNING';

    let wastedDurationMs = 0;
    if (g.loggedDurationSum > 0) {
      wastedDurationMs = g.loggedDurationSum;
    } else {
      const times = g.entries.filter((e) => e.parsedTimeMs !== undefined).map((e) => e.parsedTimeMs!);
      if (times.length >= 2) {
        const [minT, maxT] = timeRange(times);
        wastedDurationMs = maxT - minT;
      }
    }

    wastedDurationMs = Math.round(wastedDurationMs * 10) / 10;
    const percentage = traceDurationMs > 0 ? Math.min(100, Math.round((wastedDurationMs / traceDurationMs) * 100)) : 0;

    const firstSeen = g.entries[0]?.timestamp;
    const lastSeen = g.entries[g.entries.length - 1]?.timestamp;

    patterns.push({
      id: `n1-${traceId}-${patterns.length + 1}`,
      traceId,
      service: g.service,
      callType: g.callType,
      severity,
      signature: g.signature,
      sample: g.sample.slice(0, 150),
      count,
      wastedDurationMs,
      percentageOfTrace: percentage,
      lineNumbers: g.lineNumbers,
      firstSeen,
      lastSeen,
    });
  }

  return patterns;
}

// ==========================================
// SMART LOOP & REPETITIVE BURST FOLDING
// ==========================================

function checkSignalEntry(entry: LogEntry, isFirst: boolean, isLast: boolean): boolean {
  if (isFirst || isLast) return true;
  if (entry.level === 'WARN' || entry.level === 'ERROR' || entry.level === 'FATAL') return true;
  if (entry.isHttp || entry.isSql) return true;
  if (entry.isRootCause || entry.isCascadingError) return true;
  const msg = entry.message;
  if (
    msg.includes('HTTP Request') ||
    msg.includes('HTTP Response') ||
    msg.includes('RabbitListener') ||
    msg.includes('Consumer') ||
    msg.includes('Exception') ||
    msg.includes('Error') ||
    msg.includes('failed') ||
    msg.includes('timeout')
  ) {
    return true;
  }
  return false;
}

export function buildWaterfallWithFolding(
  entries: LogEntry[],
  totalTraceDurationMs: number,
  n1Patterns: N1Pattern[]
): WaterfallStep[] {
  if (entries.length === 0) return [];

  const n1Signatures = new Set(n1Patterns.map((p) => p.signature));
  const steps: WaterfallStep[] = [];

  const startMs = entries[0].parsedTimeMs ?? 0;
  let prevMs = startMs;

  let i = 0;
  while (i < entries.length) {
    const entry = entries[i];
    const currentMs = entry.parsedTimeMs ?? prevMs;
    const deltaMs = Math.max(0, currentMs - prevMs);
    const offsetMs = Math.max(0, currentMs - startMs);

    // 1. Fold N+1 Repeated Database Queries
    if (entry.normalizedSignature && n1Signatures.has(entry.normalizedSignature)) {
      const sig = entry.normalizedSignature;
      let j = i;
      const foldedGroup: LogEntry[] = [];
      let groupWastedMs = 0;

      while (j < entries.length && entries[j].normalizedSignature === sig) {
        foldedGroup.push(entries[j]);
        if (entries[j].durationMs) {
          groupWastedMs += entries[j].durationMs!;
        }
        j++;
      }

      if (foldedGroup.length >= 3) {
        const lastEntry = foldedGroup[foldedGroup.length - 1];
        const groupStartMs = entry.parsedTimeMs ?? currentMs;
        const groupEndMs = lastEntry.parsedTimeMs ?? groupStartMs;

        if (groupWastedMs === 0 && groupEndMs > groupStartMs) {
          groupWastedMs = groupEndMs - groupStartMs;
        }

        const safeTraceDur = Math.max(1, totalTraceDurationMs);
        const relPercent = Math.min(100, Math.max(2, (groupWastedMs / safeTraceDur) * 100));
        const offsetPercent = Math.min(98, (offsetMs / safeTraceDur) * 100);

        steps.push({
          index: steps.length + 1,
          entry,
          deltaMs: Math.round(deltaMs * 10) / 10,
          offsetMs: Math.round(offsetMs * 10) / 10,
          relativePercent: Math.round(relPercent * 10) / 10,
          offsetPercent: Math.round(offsetPercent * 10) / 10,
          isBlockingStep: deltaMs >= 100 || groupWastedMs >= 100,
          isFoldedGroup: true,
          foldedSignature: sig,
          foldedCount: foldedGroup.length,
          foldedWastedMs: Math.round(groupWastedMs * 10) / 10,
          foldedEntries: foldedGroup,
          isExpanded: false,
          isSignalEntry: true,
        });

        prevMs = groupEndMs;
        i = j;
        continue;
      }
    }

    // 2. Fold Repetitive Bursts & Loops (e.g. SupplierServiceImpl, SettingsServiceImpl, OrderingHTTPClient)
    const isBurstCandidate =
      (entry.logger && (entry.logger.includes('.') || /(?:Service|Client|Repository|Dao|Helper|Handler|Worker)/i.test(entry.logger))) ||
      entry.normalizedSignature;

    if (
      isBurstCandidate &&
      entry.level !== 'ERROR' &&
      entry.level !== 'FATAL'
    ) {
      const sig = entry.logger || entry.normalizedSignature!;
      let j = i;
      const burstGroup: LogEntry[] = [];
      let groupWastedMs = 0;

      while (
        j < entries.length &&
        (entries[j].logger === sig || (entries[j].normalizedSignature && entries[j].normalizedSignature === sig)) &&
        entries[j].level !== 'ERROR' &&
        entries[j].level !== 'FATAL'
      ) {
        burstGroup.push(entries[j]);
        if (entries[j].durationMs) {
          groupWastedMs += entries[j].durationMs!;
        }
        j++;
      }

      if (burstGroup.length >= 3) {
        const lastEntry = burstGroup[burstGroup.length - 1];
        const groupStartMs = entry.parsedTimeMs ?? currentMs;
        const groupEndMs = lastEntry.parsedTimeMs ?? groupStartMs;

        if (groupWastedMs === 0 && groupEndMs > groupStartMs) {
          groupWastedMs = groupEndMs - groupStartMs;
        }

        const safeTraceDur = Math.max(1, totalTraceDurationMs);
        const relPercent = Math.min(100, Math.max(2, (groupWastedMs / safeTraceDur) * 100));
        const offsetPercent = Math.min(98, (offsetMs / safeTraceDur) * 100);
        const totalLines = burstGroup.reduce((acc, e) => acc + (e.endLineNumber - e.lineNumber + 1), 0);
        const loggerLabel = entry.logger || entry.service;

        steps.push({
          index: steps.length + 1,
          entry,
          deltaMs: Math.round(deltaMs * 10) / 10,
          offsetMs: Math.round(offsetMs * 10) / 10,
          relativePercent: Math.round(relPercent * 10) / 10,
          offsetPercent: Math.round(offsetPercent * 10) / 10,
          isBlockingStep: deltaMs >= 100 || groupWastedMs >= 100,
          isFoldedGroup: true,
          foldedSignature: sig,
          foldedCount: burstGroup.length,
          foldedWastedMs: Math.round(groupWastedMs * 10) / 10,
          foldedEntries: burstGroup,
          isExpanded: false,
          isRepetitiveBurst: true,
          burstCount: burstGroup.length,
          burstTotalLines: totalLines,
          burstDescription: `Repeated ${burstGroup.length} times: ${loggerLabel} (${totalLines} lines) — Click to expand`,
          burstEntries: burstGroup,
          isSignalEntry: true,
        });

        prevMs = groupEndMs;
        i = j;
        continue;
      }
    }

    // 3. Regular Waterfall Step with Signal Tagging & Root Cause Flagging
    const safeTraceDur = Math.max(1, totalTraceDurationMs);
    const stepDur = entry.durationMs ?? (i < entries.length - 1 && entries[i + 1].parsedTimeMs ? Math.max(1, entries[i + 1].parsedTimeMs! - currentMs) : 1);
    const relPercent = Math.min(100, Math.max(1.5, (stepDur / safeTraceDur) * 100));
    const offsetPercent = Math.min(98, (offsetMs / safeTraceDur) * 100);
    const isSignal = checkSignalEntry(entry, i === 0, i === entries.length - 1);

    steps.push({
      index: steps.length + 1,
      entry,
      deltaMs: Math.round(deltaMs * 10) / 10,
      offsetMs: Math.round(offsetMs * 10) / 10,
      relativePercent: Math.round(relPercent * 10) / 10,
      offsetPercent: Math.round(offsetPercent * 10) / 10,
      isBlockingStep: deltaMs >= 100,
      isSignalEntry: isSignal,
      isRootCause: entry.isRootCause,
      isCascadingError: entry.isCascadingError,
    });

    prevMs = currentMs;
    i++;
  }

  return steps;
}
