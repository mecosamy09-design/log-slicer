import {
  BusinessContextItem,
  CleanedFrame,
  CleanedStackTrace,
  LogEntry,
  RepetitiveBurst,
  StackTraceGroup,
  Trace,
} from '../models/log-entry.model';

export interface HttpRpcCall {
  step: number;
  sourceService: string;
  sourceFile: string;
  sourceLine: number;
  targetService?: string;
  targetFile?: string;
  targetLine?: number;
  method: string;
  url: string;
  path: string;
  body?: string;
  statusCode?: number;
  statusText?: string;
  durationMs?: number;
  isError: boolean;
  isSlow?: boolean; // hop duration >= 500ms
  callCount?: number;
}

export interface TraceDiagnosticSummary {
  verdict: 'CRITICAL_ERROR' | 'N1_BOTTLENECK' | 'LATENCY_BOTTLENECK' | 'HEALTHY';
  verdictTitle: string;
  verdictDescription: string;
  rootCauseMessage?: string;
  exceptionType?: string;
  failingService?: string;
  failingFile?: string;
  failingLine?: number;
  failingThread?: string;
  failingSpanId?: string;
  rootCauseEntryId?: string;
  cascadingErrorsCount: number;
  requestPayload?: string;
  stackTrace?: string[];
  cleanedStackTrace?: CleanedStackTrace;
  businessContext: BusinessContextItem[];
  httpCalls: HttpRpcCall[];
  n1Summary?: {
    query: string;
    count: number;
    wastedMs: number;
    service: string;
    file: string;
    lineRange: string;
  };
  threadNames: string[];
  asyncIds: string[];
  totalErrors: number;
  totalWarnings: number;
  totalHttpCalls: number;
  totalSqlQueries: number;
  dominantService: string;
  dominantFile: string;
  primaryTimestamp?: string;
}

const HTTP_SEND_RE = /HTTP\s+Request\s+send\s+URL\s*=>\s*\[?(https?:\/\/[^\s"'<>\[\]\)]+)\]?/i;
const HTTP_BODY_RE = /HTTP\s+Request\s+send\s+Body\s*=>\s*(.+)/i;
const HTTP_RESP_RE = /HTTP\s+Response\s+code\s*:\s*(\d{3})/i;
const EXCEPTION_NAME_RE = /\b([a-zA-Z0-9_.]*(?:Exception|Error))\b/;

// Smart Java Stack Trace Cleaner (com.fawry.* Focus & Hoisted Deepest Cause)
export function parseCleanStackTrace(rawLines: string[]): CleanedStackTrace {
  if (!rawLines || rawLines.length === 0) {
    return {
      originalMessage: '',
      groups: [],
      allRawLines: [],
    };
  }

  const originalMessage = rawLines[0]?.trim() || '';
  let deepestCauseHeader: string | undefined;
  let rootExceptionClass: string | undefined;

  // Search for "Caused by:" lines in the stack trace
  const causedByLines: string[] = [];
  for (const line of rawLines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('Caused by:')) {
      causedByLines.push(trimmed);
    }
  }

  if (causedByLines.length > 0) {
    deepestCauseHeader = causedByLines[causedByLines.length - 1];
    const match = deepestCauseHeader.match(/Caused by:\s*([a-zA-Z0-9_.]*(?:Exception|Error))/);
    if (match) {
      rootExceptionClass = match[1].split('.').pop();
    }
  } else {
    const match = originalMessage.match(EXCEPTION_NAME_RE);
    if (match) {
      rootExceptionClass = match[1].split('.').pop();
      deepestCauseHeader = originalMessage;
    }
  }

  // Parse frames
  const frameRegex = /^\s*at\s+([a-zA-Z0-9_$.]+)\(([^)]+)\)/;
  const groups: StackTraceGroup[] = [];
  let currentGroup: StackTraceGroup | null = null;

  for (let idx = 1; idx < rawLines.length; idx++) {
    const line = rawLines[idx];
    const match = line.match(frameRegex);

    if (match) {
      const fullMethod = match[1];
      const location = match[2];
      const isApp =
        fullMethod.startsWith('com.fawry.') ||
        fullMethod.startsWith('c.f.') ||
        fullMethod.startsWith('com.f.');

      let fileName: string | undefined;
      let lineNumber: number | undefined;
      const locMatch = location.match(/^([^:]+):(\d+)$/);
      if (locMatch) {
        fileName = locMatch[1];
        lineNumber = parseInt(locMatch[2], 10);
      } else {
        fileName = location;
      }

      const methodParts = fullMethod.split('.');
      const methodName = methodParts.pop();
      const className = methodParts.join('.');

      const frame: CleanedFrame = {
        raw: line,
        isAppFrame: isApp,
        className,
        methodName,
        fileName,
        lineNumber,
      };

      if (!currentGroup || currentGroup.isAppGroup !== isApp) {
        currentGroup = {
          isAppGroup: isApp,
          frames: [frame],
          isExpanded: isApp, // App frames expanded by default, framework frames collapsed
        };
        groups.push(currentGroup);
      } else {
        currentGroup.frames.push(frame);
      }
    } else {
      // Non-frame line like "Caused by: ..." or "... 42 more"
      const isCausedBy = line.trim().startsWith('Caused by:');
      const frame: CleanedFrame = {
        raw: line,
        isAppFrame: isCausedBy,
        className: line.trim(),
      };
      if (!currentGroup || currentGroup.isAppGroup !== isCausedBy) {
        currentGroup = {
          isAppGroup: isCausedBy,
          frames: [frame],
          isExpanded: true,
        };
        groups.push(currentGroup);
      } else {
        currentGroup.frames.push(frame);
      }
    }
  }

  return {
    deepestCauseHeader,
    rootExceptionClass,
    originalMessage,
    groups,
    allRawLines: rawLines,
  };
}

export interface BusinessContextPatternDef {
  key: string;
  label: string;
  shortLabel: string;
  icon: string;
  regex: RegExp;
}

export const BUSINESS_CONTEXT_PATTERNS: BusinessContextPatternDef[] = [
  {
    key: 'orderId',
    label: 'Order ID',
    shortLabel: 'Order ID',
    icon: 'receipt_long',
    regex: /(?:orderId|order_id|order\s*#|cart\s*#)[\s":=]*([A-Z0-9_\-]+)|\b(?:order|cart)[\s:=]+([A-Z]*\d[A-Z0-9_\-]*)/gi,
  },
  {
    key: 'supplierId',
    label: 'Supplier ID',
    shortLabel: 'Supplier ID',
    icon: 'storefront',
    regex: /(?:supplier\s*Id|supplierId|supplier_id|\bsupplier\s*#)[\s":=]*([A-Z0-9_\-]*[0-9][A-Z0-9_\-]*)/gi,
  },
  {
    key: 'beId',
    label: 'Business Entity ID',
    shortLabel: 'Entity ID',
    icon: 'apartment',
    regex: /(?:beId|be_id|entityId|entity\s*Id|\bentity)[\s":=]+(-?[0-9]+)|business-entities\/(-?[0-9]+)/gi,
  },
  {
    key: 'sku',
    label: 'Product SKU',
    shortLabel: 'SKU',
    icon: 'inventory_2',
    regex: /(?:sku|product_sku)[\s":=]+([A-Z0-9_\-]+)/gi,
  },
  {
    key: 'deviceId',
    label: 'Device ID',
    shortLabel: 'Device ID',
    icon: 'devices',
    regex: /(?:deviceId|device_id)[\s":=]+([A-Z0-9_\-]+)/gi,
  },
  {
    key: 'channelId',
    label: 'Channel',
    shortLabel: 'Channel',
    icon: 'podcasts',
    regex: /(?:channelId|channel_id)[\s":=]+([A-Z0-9_\-]+)/gi,
  },
  {
    key: 'amount',
    label: 'Amount',
    shortLabel: 'Amount',
    icon: 'payments',
    regex: /(?:amount|charge of|price)[\s":=]+\$?([0-9]+(?:\.[0-9]{2})?)/gi,
  },
];

export function extractEntryBusinessContext(entry: LogEntry): BusinessContextItem[] {
  const items: BusinessContextItem[] = [];
  const foundKeys = new Set<string>();
  const text = entry.message + (entry.rawLines ? ' ' + entry.rawLines.join(' ') : '');

  for (const pat of BUSINESS_CONTEXT_PATTERNS) {
    pat.regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pat.regex.exec(text)) !== null) {
      const val = (match[1] || match[2] || '').trim();
      if (!val || val === 'null' || val === 'undefined' || val === 'true' || val === 'false') continue;
      const uniqueKey = `${pat.key}:${val}`;
      if (!foundKeys.has(uniqueKey)) {
        foundKeys.add(uniqueKey);
        items.push({
          key: pat.key,
          label: pat.label,
          value: val,
          icon: pat.icon,
        });
      }
    }
  }

  return items;
}

// Auto-Extracted Business Context Pills
export function extractBusinessContext(entries: LogEntry[]): BusinessContextItem[] {
  const items: BusinessContextItem[] = [];
  const foundKeys = new Set<string>();

  for (const entry of entries) {
    for (const item of extractEntryBusinessContext(entry)) {
      const uniqueKey = `${item.key}:${item.value}`;
      if (!foundKeys.has(uniqueKey)) {
        foundKeys.add(uniqueKey);
        items.push(item);
      }
    }
  }

  return items;
}

// Loop & Repetitive Call Folding Detection
export function detectRepetitiveBursts(entries: LogEntry[]): RepetitiveBurst[] {
  const bursts: RepetitiveBurst[] = [];
  if (!entries || entries.length < 3) return bursts;

  let i = 0;
  while (i < entries.length) {
    const entry = entries[i];
    const sig = entry.normalizedSignature || entry.logger || entry.message.slice(0, 40);
    let j = i + 1;
    const burstGroup: LogEntry[] = [entry];

    while (j < entries.length) {
      const nextEntry = entries[j];
      const nextSig = nextEntry.normalizedSignature || nextEntry.logger || nextEntry.message.slice(0, 40);
      if (nextSig === sig || (entry.logger && nextEntry.logger && entry.logger === nextEntry.logger)) {
        burstGroup.push(nextEntry);
        j++;
      } else {
        break;
      }
    }

    if (burstGroup.length >= 3) {
      bursts.push({
        signature: sig,
        service: entry.service,
        loggerName: entry.logger,
        count: burstGroup.length,
        totalLines: burstGroup.reduce((acc, e) => acc + (e.endLineNumber - e.lineNumber + 1), 0),
        firstLineNumber: burstGroup[0].lineNumber,
        lastLineNumber: burstGroup[burstGroup.length - 1].lineNumber,
        entries: burstGroup,
        isExpanded: false,
      });
      i = j;
    } else {
      i++;
    }
  }

  return bursts;
}

// Signal-Only Evaluation (Trace entry/exit, HTTP/MQ calls, and WARN/ERROR)
export function isSignalEntry(entry: LogEntry, isFirst: boolean, isLast: boolean): boolean {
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

export function extractTraceDiagnosticSummary(trace: Trace): TraceDiagnosticSummary {
  const entries = trace.entries || [];
  let totalErrors = 0;
  let totalWarnings = 0;
  let totalSqlQueries = 0;

  const errorEntries: LogEntry[] = [];
  const warnEntries: LogEntry[] = [];
  const threadSet = new Set<string>();
  const asyncSet = new Set<string>();

  // 1. Scan entries for threads, async IDs, error patterns, SQL queries
  for (const e of entries) {
    if (e.threadName) threadSet.add(e.threadName);
    if (e.asyncId) asyncSet.add(e.asyncId);
    if (e.spanId) asyncSet.add(e.spanId);

    if (e.isSql) totalSqlQueries++;

    if (e.level === 'ERROR' || e.level === 'FATAL') {
      totalErrors++;
      errorEntries.push(e);
    } else if (e.level === 'WARN') {
      totalWarnings++;
      warnEntries.push(e);
    } else if (e.message.includes('Exception') || e.message.includes('HTTP Response code : 5')) {
      errorEntries.push(e);
    }
  }

  // 2. Parse HTTP Calls & RPC Exchanges
  const httpCalls: HttpRpcCall[] = [];
  let currentSend: { url: string; line: number; file: string; service: string; body?: string; startTime?: number } | null = null;
  let stepIdx = 1;

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const sendMatch = e.message.match(HTTP_SEND_RE);
    if (sendMatch) {
      currentSend = {
        url: sendMatch[1],
        line: e.lineNumber,
        file: e.sourceFile || '',
        service: e.service,
        startTime: e.parsedTimeMs,
      };
      continue;
    }

    if (currentSend) {
      const bodyMatch = e.message.match(HTTP_BODY_RE);
      if (bodyMatch) {
        currentSend.body = bodyMatch[1].trim() !== 'null' ? bodyMatch[1].trim() : undefined;
        continue;
      }

      const respMatch = e.message.match(HTTP_RESP_RE);
      if (respMatch) {
        const code = parseInt(respMatch[1], 10);
        let path = currentSend.url;
        try {
          const u = new URL(currentSend.url);
          path = u.pathname;
        } catch {}

        // Identify target service from URL path (e.g. /be-api/... => be-api)
        let targetService: string | undefined;
        let targetFile: string | undefined;
        let targetLine: number | undefined;

        for (const s of trace.services) {
          if (path.includes(s.toLowerCase())) {
            targetService = s;
            break;
          }
        }

        // Find ingress entry in target service
        if (targetService) {
          const ingressEntry = entries.find((en) => en.service === targetService);
          if (ingressEntry) {
            targetFile = ingressEntry.sourceFile;
            targetLine = ingressEntry.lineNumber;
          }
        }

        let hopDurationMs: number | undefined;
        if (currentSend.startTime && e.parsedTimeMs) {
          hopDurationMs = Math.max(0, e.parsedTimeMs - currentSend.startTime);
        } else if (e.durationMs) {
          hopDurationMs = e.durationMs;
        }

        const isSlow = hopDurationMs !== undefined && hopDurationMs >= 500;

        httpCalls.push({
          step: stepIdx++,
          sourceService: currentSend.service,
          sourceFile: currentSend.file,
          sourceLine: currentSend.line,
          targetService: targetService || 'Downstream API',
          targetFile,
          targetLine,
          method: currentSend.body ? 'POST' : 'GET',
          url: currentSend.url,
          path,
          body: currentSend.body,
          statusCode: code,
          statusText: code === 200 ? 'OK' : code === 500 ? 'Internal Server Error' : `HTTP ${code}`,
          durationMs: hopDurationMs,
          isError: code >= 400,
          isSlow,
        });

        currentSend = null;
      }
    }
  }

  // 3. Classify Root Cause vs Cascading Errors & Smart Stack Trace Cleaner
  let rootCauseMessage: string | undefined;
  let exceptionType: string | undefined;
  let failingService: string | undefined;
  let failingFile: string | undefined;
  let failingLine: number | undefined;
  let failingThread: string | undefined;
  let failingSpanId: string | undefined;
  let rootCauseEntryId: string | undefined;
  let requestPayload: string | undefined;
  let stackTrace: string[] | undefined;
  let cleanedStackTrace: CleanedStackTrace | undefined;
  let cascadingErrorsCount = 0;

  if (errorEntries.length > 0) {
    // Tag the earliest or deepest underlying error as ROOT CAUSE, and subsequent as CASCADING
    // Priority: entry with multi-line stack trace or earliest exception
    let rootError = errorEntries.find((e) => e.rawLines && e.rawLines.length > 1);
    if (!rootError) {
      rootError = errorEntries.find((e) => e.message.includes('Exception')) || errorEntries[0];
    }

    // Mark root cause entry and cascading entries
    for (const e of errorEntries) {
      if (e.id === rootError.id) {
        e.isRootCause = true;
        e.isCascadingError = false;
      } else {
        e.isRootCause = false;
        e.isCascadingError = true;
      }
    }

    cascadingErrorsCount = Math.max(0, errorEntries.length - 1);
    rootCauseEntryId = rootError.id;
    failingService = rootError.service;
    failingFile = rootError.sourceFile;
    failingLine = rootError.lineNumber;
    failingThread = rootError.threadName;
    failingSpanId = rootError.asyncId || rootError.spanId;
    stackTrace = rootError.rawLines;

    cleanedStackTrace = parseCleanStackTrace(rootError.rawLines || [rootError.message]);
    if (cleanedStackTrace.rootExceptionClass) {
      exceptionType = cleanedStackTrace.rootExceptionClass;
    } else {
      const exMatch = rootError.message.match(EXCEPTION_NAME_RE);
      if (exMatch) {
        exceptionType = exMatch[1].split('.').pop();
      }
    }

    // Clean first line of error message
    const lines = rootError.message.split('\n');
    rootCauseMessage = lines[0].trim();
    if (lines.length > 1 && lines[1].trim()) {
      rootCauseMessage += ' · ' + lines[1].trim();
    }

    // Check if there was an associated request payload
    const failedCall = httpCalls.find((h) => h.isError);
    if (failedCall?.body) {
      requestPayload = failedCall.body;
    }
  }

  // 4. Auto-Extract Business Context Pills
  const businessContext = extractBusinessContext(entries);

  // 5. Determine N+1 Summary
  let n1Summary: TraceDiagnosticSummary['n1Summary'];
  if (trace.hasN1 && trace.n1Patterns && trace.n1Patterns.length > 0) {
    const p = trace.n1Patterns[0];
    const firstLine = p.lineNumbers[0];
    const lastLine = p.lineNumbers[p.lineNumbers.length - 1];
    const matchedEntry = entries.find((e) => e.lineNumber === firstLine);

    n1Summary = {
      query: p.sample,
      count: p.count,
      wastedMs: p.wastedDurationMs,
      service: p.service,
      file: matchedEntry?.sourceFile || `${p.service}.log`,
      lineRange: `L${firstLine}–L${lastLine}`,
    };
  }

  // 6. Verdict determination
  let verdict: TraceDiagnosticSummary['verdict'] = 'HEALTHY';
  let verdictTitle = 'Healthy Distributed Trace';
  let verdictDescription = 'All service hops succeeded with HTTP 200 and zero exceptions.';

  if (totalErrors > 0 || httpCalls.some((h) => h.isError)) {
    verdict = 'CRITICAL_ERROR';
    verdictTitle = exceptionType
      ? `${exceptionType} in ${failingService || 'Service'}`
      : `Critical Failure in ${failingService || 'Service'}`;
    verdictDescription = rootCauseMessage
      ? rootCauseMessage
      : `Downstream service failure occurred in ${failingService || 'service'} (${failingFile || 'log'}:${failingLine || 0})`;
  } else if (n1Summary) {
    verdict = 'N1_BOTTLENECK';
    verdictTitle = `N+1 Query Bottleneck (${n1Summary.count}x Repeats)`;
    verdictDescription = `Repetitive loop wasted ${n1Summary.wastedMs}ms in ${n1Summary.service} (${n1Summary.file}:${n1Summary.lineRange}).`;
  } else if (trace.durationMs > 100) {
    verdict = 'LATENCY_BOTTLENECK';
    verdictTitle = `Latency Bottleneck (${trace.durationMs}ms)`;
    verdictDescription = `Distributed execution required ${trace.durationMs}ms across ${trace.services.length} services.`;
  }

  // Dominant file (highest duration)
  let dominantFile = trace.fileContributions?.[0]?.fileName || trace.sourceFiles?.[0] || 'Unknown';
  let dominantService = trace.fileContributions?.[0]?.service || trace.services?.[0] || 'Unknown';
  let maxDur = 0;
  for (const c of trace.fileContributions || []) {
    if (c.durationMs > maxDur) {
      maxDur = c.durationMs;
      dominantFile = c.fileName;
      dominantService = c.service;
    }
  }

  return {
    verdict,
    verdictTitle,
    verdictDescription,
    rootCauseMessage,
    exceptionType,
    failingService,
    failingFile,
    failingLine,
    failingThread,
    failingSpanId,
    rootCauseEntryId,
    cascadingErrorsCount,
    requestPayload,
    stackTrace,
    cleanedStackTrace,
    businessContext,
    httpCalls,
    n1Summary,
    threadNames: Array.from(threadSet),
    asyncIds: Array.from(asyncSet),
    totalErrors,
    totalWarnings,
    totalHttpCalls: httpCalls.length,
    totalSqlQueries,
    dominantService,
    dominantFile,
    primaryTimestamp: trace.startTime || entries[0]?.timestamp,
  };
}
