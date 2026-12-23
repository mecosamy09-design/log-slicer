import { IssueGroup, IssueLineReference, LogEntry, Trace } from '../models/log-entry.model';

const FRAMEWORK_FRAME_PREFIXES = [
  'org.springframework.cglib.',
  'org.springframework.aop.',
  'org.springframework.transaction.interceptor.',
  'org.springframework.security.web.',
  'org.springframework.web.filter.',
  'org.springframework.web.servlet.',
  'org.springframework.web.method.',
  'org.springframework.web.client.HttpServerErrorException.create',
  'org.springframework.web.client.DefaultResponseErrorHandler',
  'org.springframework.web.client.RestTemplate',
  'jdk.internal.',
  'java.base/',
  'java.lang.reflect.',
  'java.lang.Thread.run',
  'sun.reflect.',
  'org.apache.catalina.',
  'org.apache.tomcat.',
  'org.apache.coyote.',
  'jakarta.servlet.',
  'javax.servlet.',
  'org.hibernate.internal.',
  'io.undertow.',
  'org.jboss.',
  'org.eclipse.jetty.',
  'io.netty.',
  'reactor.core.publisher.',
];

const ISO_TS_RE =
  /\b\d{4}[-/.]\d{2}[-/.]\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/g;
const TIME_ONLY_RE = /\b\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const HEX_LITERAL_RE = /\b0x[0-9a-f]+\b/gi;
const LONG_HEX_ID_RE = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{12,64}\b/gi;
const IPV4_RE = /\b\d{1,3}(?:\.\d{1,3}){3}(?::\d{2,5})?\b/g;
const DURATION_TOKEN_RE = /\b\d+(?:\.\d+)?\s*(?:ms|µs|us|ns|sec|s)\b/gi;
const PREFIXED_BIZ_ID_RE = /\b([A-Z]{2,8})-\d+[A-Z0-9_-]*\b/g;
const NAMED_KV_ID_RE =
  /\b(supplier\s*Id|supplierId|supplier_id|beId|be_id|entityId|entity\s*Id|orderId|order_id|userId|user_id|customerId|customer_id|branchId|branch_id|traceId|trace_id|requestId|request_id|reqId|req_id|correlationId|correlation_id|spanId|span_id|asyncId|async_id|deviceId|device_id|sessionId|session_id|cartId|cart_id|accountId|account_id|merchantId|merchant_id|txnId|transactionId)(\s*[:=]\s*|\s+)(?:"[^"]+"|'[^']+'|-?[A-Za-z0-9_.-]+)/gi;
const JSON_KV_ID_RE =
  /"(supplierId|supplier_id|beId|be_id|entityId|entity_id|orderId|order_id|userId|user_id|customerId|customer_id|branchId|branch_id|traceId|trace_id|requestId|request_id|spanId|span_id|asyncId|async_id|deviceId|device_id|sessionId|session_id|amount|price|timestamp|time)"\s*:\s*(?:"[^"]*"|-?\d+(?:\.\d+)?)/gi;
const URL_NUMERIC_PATH_RE = /\/(-?\d+)(?=\/|$|\?)/g;
const HASH_NUMBER_RE = /#\s*[A-Za-z0-9_-]*\d[A-Za-z0-9_-]*/g;
const HTTP_STATUS_PROTECT_RE =
  /\b(HTTP(?:\/\d(?:\.\d)?)?\s+|status(?:\s+code)?\s*[:=]?\s*|code\s*[:=]\s*|returned\s+)([45]\d{2})\b/gi;
const LEADING_HTTP_STATUS_PROTECT_RE = /\b([45]\d{2})(\s+(?:Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout|Not Found|Bad Request|Unauthorized|Forbidden|Conflict|Too Many Requests))\b/gi;
const GENERIC_NUMBER_RE = /(?:^|(?<=[\s:=(\[{,"']))-?\d+(?:\.\d+)?(?=$|[\s,.;:)\]}"'])/g;

const ERROR_ID_EXTRACT_RE = /\berror[\s_-]?(?:id|code)["']?\s*[:=]\s*["']?([A-Za-z0-9][\w.:-]*)/i;
const JAVA_FRAME_RE = /^\s*at\s+([a-zA-Z0-9_$.\/]+)\(([^)]+)\)/;
const PYTHON_FRAME_RE = /^\s*File\s+"([^"]+)",\s+line\s+(\d+),\s+in\s+([a-zA-Z0-9_<>]+)/;
const JS_FRAME_RE = /^\s*at\s+(?:([a-zA-Z0-9_$.<>]+)\s+\()?([^():]+:\d+(?::\d+)?)\)?/;
const EXCEPTION_CLASS_RE =
  /\b((?:[a-z_][a-zA-Z0-9_]*\.)+[A-Z][a-zA-Z0-9_$]*(?:Exception|Error|Fault|Failure|Throwable)|[A-Z][a-zA-Z0-9_$]*(?:Exception|Error|Fault|Throwable))\b/;

/**
 * Normalizes an error message by stripping dynamic IDs, timestamps, UUIDs, hex tokens,
 * IP addresses, durations, and numeric parameters while preserving HTTP 4xx/5xx status codes
 * and errorId codes.
 */
export function normalizeErrorMessage(rawMessage: string): string {
  if (!rawMessage) return '';

  // Take the primary message line (before multi-line stack frames)
  const firstLine = rawMessage
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0 && !l.startsWith('at ') && !l.startsWith('... ')) || '';

  let msg = firstLine
    .replace(
      /^(?:Caused by:\s*)?(?:[a-z_][a-zA-Z0-9_]*\.)+[A-Z][a-zA-Z0-9_$]*(?:Exception|Error|Fault|Throwable)\s*:\s*/i,
      ''
    )
    .replace(
      /^(?:Caused by:\s*)?[A-Z][a-zA-Z0-9_$]*(?:Exception|Error|Fault|Throwable)\s*:\s*/i,
      ''
    );

  // Temporarily protect explicit errorId / errorCode tokens so numbers inside error codes are preserved
  const protectedErrorIds: string[] = [];
  msg = msg.replace(/\berror[\s_-]?(?:id|code)["']?\s*[:=]\s*["']?([A-Za-z0-9][\w.:-]*)/gi, (full) => {
    const token = `__ERR_ID_${protectedErrorIds.length}__`;
    protectedErrorIds.push(full);
    return token;
  });

  // Strip leading timestamp if present
  msg = msg.replace(ISO_TS_RE, '<ts>');
  msg = msg.replace(TIME_ONLY_RE, '<time>');

  // Strip UUIDs & Hex tokens
  msg = msg.replace(UUID_RE, '<uuid>');
  msg = msg.replace(HEX_LITERAL_RE, '<hex>');
  msg = msg.replace(LONG_HEX_ID_RE, '<hex>');

  // Strip IPv4 addresses
  msg = msg.replace(IPV4_RE, '<ip>');

  // Strip durations (e.g. 245ms, 1.5s)
  msg = msg.replace(DURATION_TOKEN_RE, '<duration>');

  // Normalize JSON key-value dynamic IDs
  msg = msg.replace(JSON_KV_ID_RE, '"$1":"<id>"');

  // Normalize named key-value or space-separated business IDs (e.g. supplier Id 5544, orderId: ORD-9912, beId -7)
  msg = msg.replace(NAMED_KV_ID_RE, (_m, key: string, sep: string) => `${key}${sep}<id>`);

  // Normalize prefixed business IDs (e.g. ORD-9912 -> ORD-<id>)
  msg = msg.replace(PREFIXED_BIZ_ID_RE, '$1-<id>');

  // Normalize #1234 or #ORD-9912 references
  msg = msg.replace(HASH_NUMBER_RE, '#<id>');

  // Normalize numeric URL path segments (e.g. /business-entities/-7/checkout -> /business-entities/<id>/checkout)
  msg = msg.replace(URL_NUMERIC_PATH_RE, '/<id>');

  // Temporarily protect HTTP 4xx/5xx status codes before stripping arbitrary numbers
  const protectedStatuses: string[] = [];
  msg = msg.replace(HTTP_STATUS_PROTECT_RE, (_m, prefix: string, code: string) => {
    const token = `__HTTP_STATUS_${protectedStatuses.length}__`;
    protectedStatuses.push(`${prefix}${code}`);
    return token;
  });
  msg = msg.replace(LEADING_HTTP_STATUS_PROTECT_RE, (_m, code: string, suffix: string) => {
    const token = `__HTTP_STATUS_${protectedStatuses.length}__`;
    protectedStatuses.push(`${code}${suffix}`);
    return token;
  });

  // Replace standalone numbers (record IDs, counts, negative entity IDs like -7, ports)
  msg = msg.replace(GENERIC_NUMBER_RE, '<num>');

  // Restore protected HTTP status codes and errorId tokens
  for (let i = 0; i < protectedStatuses.length; i++) {
    msg = msg.replace(`__HTTP_STATUS_${i}__`, protectedStatuses[i]);
  }
  for (let i = 0; i < protectedErrorIds.length; i++) {
    msg = msg.replace(`__ERR_ID_${i}__`, protectedErrorIds[i]);
  }

  return msg.replace(/\s+/g, ' ').trim();
}

/**
 * Strips dynamic proxy suffixes (such as Spring CGLIB / Hibernate proxies) from class/frame names.
 */
export function normalizeFrameLocation(frame: string): string {
  if (!frame) return '';
  return frame
    .trim()
    .replace(/^at\s+/, '')
    .replace(/\$\$EnhancerBy[A-Za-z0-9_$]+/g, '')
    .replace(/\$\$SpringCGLIB\$\$[A-Za-z0-9_]+/g, '')
    .replace(/\$HibernateProxy\$[A-Za-z0-9_]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export const normalizeStackFrame = normalizeFrameLocation;

export interface ExtractedIssueMetadata {
  exceptionType: string;
  fullExceptionClass?: string;
  rawHeadline: string;
  normalizedMessage: string;
  topFrame?: string;
  normalizedTopFrame?: string;
  logger?: string;
  errorId?: string;
  fingerprint: string;
  issueId: string;
}

function isApplicationFrame(classAndMethod: string): boolean {
  return (
    classAndMethod.startsWith('com.fawry.') ||
    classAndMethod.startsWith('c.f.') ||
    classAndMethod.startsWith('com.f.')
  );
}

function isFrameworkNoiseFrame(classAndMethod: string): boolean {
  return FRAMEWORK_FRAME_PREFIXES.some((prefix) => classAndMethod.startsWith(prefix));
}

function shortExceptionName(fullClass: string): string {
  const clean = normalizeFrameLocation(fullClass);
  const parts = clean.split('.');
  return parts[parts.length - 1] || clean;
}

/**
 * Fast deterministic FNV-1a 32-bit hash for issue IDs.
 */
export function hashFingerprint(fingerprint: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < fingerprint.length; i++) {
    hash ^= fingerprint.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return 'issue-' + (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Extracts the root exception class/type, normalized error message, top application frame,
 * and deterministic fingerprint from an ERROR / FATAL LogEntry.
 */
export function computeIssueFingerprint(entry: LogEntry): ExtractedIssueMetadata {
  const lines =
    entry.rawLines && entry.rawLines.length > 0
      ? entry.rawLines
      : (entry.message || '').split(/\r?\n/);

  const fullText = lines.join('\n');

  // 1. Extract optional errorId / errorCode
  const errIdMatch = fullText.match(ERROR_ID_EXTRACT_RE);
  const errorId = errIdMatch?.[1]?.trim();

  // 2. Scan for deepest "Caused by:" and stack frames
  let deepestCausedByIdx = -1;
  let deepestCauseClass: string | undefined;
  let deepestCauseMessage: string | undefined;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('Caused by:')) {
      deepestCausedByIdx = i;
      const afterCaused = trimmed.slice('Caused by:'.length).trim();
      const colonIdx = afterCaused.indexOf(':');
      if (colonIdx > 0) {
        const candidateClass = afterCaused.slice(0, colonIdx).trim();
        if (EXCEPTION_CLASS_RE.test(candidateClass)) {
          deepestCauseClass = candidateClass;
          deepestCauseMessage = afterCaused.slice(colonIdx + 1).trim();
        }
      } else {
        const exM = afterCaused.match(EXCEPTION_CLASS_RE);
        if (exM) {
          deepestCauseClass = exM[1];
          deepestCauseMessage = afterCaused.slice((exM.index ?? 0) + exM[1].length).replace(/^[:\s-]+/, '').trim();
        }
      }
    }
  }

  const tracebackIdx = lines.findIndex((l) => l.includes('Traceback (most recent call last)'));
  if (!deepestCauseClass && tracebackIdx >= 0) {
    for (let i = lines.length - 1; i > tracebackIdx; i--) {
      const m = lines[i].trim().match(/^([A-Za-z_][\w.]*(?:Error|Exception|Exit|Interrupt|Warning))(?::\s*(.*))?$/);
      if (m) {
        deepestCauseClass = m[1];
        deepestCauseMessage = m[2] || m[1];
        break;
      }
    }
  }

  // 3. Extract stack frames (prioritizing frames under deepest Caused by:, then app frames, then non-framework frames)
  interface ParsedFrame {
    display: string;
    normalizedKey: string;
    isApp: boolean;
    isFramework: boolean;
    afterDeepestCause: boolean;
  }

  const parsedFrames: ParsedFrame[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const afterCause = deepestCausedByIdx >= 0 && i > deepestCausedByIdx;

    const javaMatch = line.match(JAVA_FRAME_RE);
    if (javaMatch) {
      const methodPath = normalizeFrameLocation(javaMatch[1]);
      const loc = javaMatch[2].trim();
      const isApp = isApplicationFrame(methodPath);
      const isFw = !isApp && isFrameworkNoiseFrame(methodPath);
      parsedFrames.push({
        display: `${methodPath}(${loc})`,
        normalizedKey: `${methodPath}(${loc})`,
        isApp,
        isFramework: isFw,
        afterDeepestCause: afterCause,
      });
      continue;
    }

    const pyMatch = line.match(PYTHON_FRAME_RE);
    if (pyMatch) {
      const file = pyMatch[1];
      const lineNo = pyMatch[2];
      const func = pyMatch[3];
      const isFw = file.includes('site-packages') || file.includes('dist-packages');
      parsedFrames.push({
        display: `${file}:${lineNo} in ${func}`,
        normalizedKey: `${file}:${lineNo}:${func}`,
        isApp: !isFw,
        isFramework: isFw,
        afterDeepestCause: afterCause,
      });
      continue;
    }

    const jsMatch = line.match(JS_FRAME_RE);
    if (jsMatch && line.trim().startsWith('at ')) {
      const fn = jsMatch[1] ? normalizeFrameLocation(jsMatch[1]) : 'anonymous';
      const loc = jsMatch[2];
      const isFw = loc.includes('node_modules');
      parsedFrames.push({
        display: `${fn} (${loc})`,
        normalizedKey: `${fn}(${loc})`,
        isApp: !isFw,
        isFramework: isFw,
        afterDeepestCause: afterCause,
      });
    }
  }

  const chosenFrame =
    parsedFrames.find((f) => f.afterDeepestCause && f.isApp) ||
    parsedFrames.find((f) => f.isApp) ||
    parsedFrames.find((f) => f.afterDeepestCause && !f.isFramework) ||
    parsedFrames.find((f) => !f.isFramework) ||
    parsedFrames[0];

  // 4. Determine root exception class/type and primary headline message
  let fullExceptionClass = deepestCauseClass;
  let exceptionType = deepestCauseClass ? shortExceptionName(deepestCauseClass) : '';
  const firstMsgLine = (entry.message || '').split(/\r?\n/)[0]?.trim() || '';

  if (!exceptionType) {
    // Check all lines for an explicit Exception/Error class name
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('at ') || trimmed.startsWith('... ')) continue;
      const exMatch = trimmed.match(EXCEPTION_CLASS_RE);
      if (exMatch) {
        fullExceptionClass = exMatch[1];
        exceptionType = shortExceptionName(exMatch[1]);
        break;
      }
    }
  }

  if (!exceptionType) {
    // Check for HTTP 5xx status code or explicit errorId
    const http5xx = firstMsgLine.match(/\b(?:HTTP\s+|status\s*[:=]?\s*|code\s*[:=]?\s*)(5\d{2})\b/i);
    if (http5xx) {
      exceptionType = `HTTP ${http5xx[1]} Error`;
    } else if (errorId) {
      exceptionType = `Error[${errorId}]`;
    } else if (entry.logger) {
      const shortLogger = entry.logger.split('.').pop() || entry.logger;
      exceptionType = shortLogger.endsWith('Error') || shortLogger.endsWith('Exception') ? shortLogger : 'LogError';
    } else {
      exceptionType = entry.level === 'FATAL' ? 'FatalError' : 'LogError';
    }
  }

  // Build headline message to normalize
  let rawHeadline = firstMsgLine;
  if (deepestCauseMessage) {
    rawHeadline = deepestCauseMessage;
  } else if (fullExceptionClass && rawHeadline.startsWith(fullExceptionClass)) {
    const stripped = rawHeadline.slice(fullExceptionClass.length).replace(/^[:\s-]+/, '').trim();
    if (stripped) rawHeadline = stripped;
  }

  const normalizedMessage = normalizeErrorMessage(rawHeadline || firstMsgLine);
  const normalizedLogger = entry.logger ? normalizeFrameLocation(entry.logger) : undefined;
  const locationPart =
    chosenFrame?.normalizedKey ||
    (errorId ? `errorId:${errorId.toLowerCase()}` : undefined) ||
    normalizedLogger ||
    entry.service ||
    'global';

  const fingerprint = `${exceptionType}::${locationPart}::${normalizedMessage.toLowerCase()}`;
  const issueId = hashFingerprint(fingerprint);

  return {
    exceptionType,
    fullExceptionClass,
    rawHeadline: rawHeadline || firstMsgLine,
    normalizedMessage,
    topFrame: chosenFrame?.display,
    normalizedTopFrame: chosenFrame?.normalizedKey,
    logger: normalizedLogger,
    errorId,
    fingerprint,
    issueId,
  };
}

/**
 * Groups recurring ERROR and FATAL log entries across all loaded files/traces
 * by their normalized issue fingerprint in O(N) time.
 * Supports passing either (traces: Trace[], untracedEntries?: LogEntry[])
 * or (entries: LogEntry[], traceIdByEntryId?: Map<string, string>).
 */
export function groupErrorEntries(
  tracesOrEntries: Trace[] | LogEntry[],
  untracedOrTraceMap?: LogEntry[] | Map<string, string>
): IssueGroup[] {
  let entries: LogEntry[] = [];
  let traceIdByEntryId: Map<string, string> | undefined;

  if (tracesOrEntries.length > 0 && 'entries' in tracesOrEntries[0]) {
    const traces = tracesOrEntries as Trace[];
    traceIdByEntryId = new Map<string, string>();
    const seenIds = new Set<string>();
    for (const t of traces) {
      for (const e of t.entries) {
        if (!seenIds.has(e.id)) {
          seenIds.add(e.id);
          entries.push(e);
        }
        traceIdByEntryId.set(e.id, t.traceId);
      }
    }
    if (Array.isArray(untracedOrTraceMap)) {
      for (const e of untracedOrTraceMap) {
        if (!seenIds.has(e.id)) {
          seenIds.add(e.id);
          entries.push(e);
        }
      }
    }
  } else {
    entries = tracesOrEntries as LogEntry[];
    if (untracedOrTraceMap instanceof Map) {
      traceIdByEntryId = untracedOrTraceMap;
    }
  }

  interface MutableGroup {
    id: string;
    fingerprint: string;
    exceptionType: string;
    normalizedMessage: string;
    sampleMessage: string;
    topFrame?: string;
    logger?: string;
    errorId?: string;
    occurrences: number;
    services: Set<string>;
    sourceFiles: Set<string>;
    traceIds: Set<string>;
    threadNames: Set<string>;
    firstSeen?: string;
    lastSeen?: string;
    firstSeenMs?: number;
    lastSeenMs?: number;
    representativeEntry: LogEntry;
    representativeTraceId: string;
    entryIds: string[];
    lineReferences: IssueLineReference[];
    hasRootCauseEntry: boolean;
  }

  const groupsMap = new Map<string, MutableGroup>();

  for (const entry of entries) {
    if (entry.isNoise) continue;
    if (entry.level !== 'ERROR' && entry.level !== 'FATAL') continue;

    const meta = computeIssueFingerprint(entry);
    entry.issueId = meta.issueId;
    entry.issueFingerprint = meta.fingerprint;

    const resolvedTraceId =
      traceIdByEntryId?.get(entry.id) ||
      entry.traceId ||
      (entry.sourceFile ? `UNTRACED (${entry.sourceFile})` : 'UNTRACED');

    let grp = groupsMap.get(meta.fingerprint);
    if (!grp) {
      grp = {
        id: meta.issueId,
        fingerprint: meta.fingerprint,
        exceptionType: meta.exceptionType,
        normalizedMessage: meta.normalizedMessage,
        sampleMessage: meta.rawHeadline,
        topFrame: meta.topFrame,
        logger: meta.logger,
        errorId: meta.errorId,
        occurrences: 0,
        services: new Set<string>(),
        sourceFiles: new Set<string>(),
        traceIds: new Set<string>(),
        threadNames: new Set<string>(),
        firstSeen: entry.timestamp,
        lastSeen: entry.timestamp,
        firstSeenMs: entry.parsedTimeMs,
        lastSeenMs: entry.parsedTimeMs,
        representativeEntry: entry,
        representativeTraceId: resolvedTraceId,
        entryIds: [],
        lineReferences: [],
        hasRootCauseEntry: !!entry.isRootCause,
      };
      groupsMap.set(meta.fingerprint, grp);
    }

    grp.occurrences++;
    if (entry.service) grp.services.add(entry.service);
    if (entry.sourceFile) grp.sourceFiles.add(entry.sourceFile);
    if (resolvedTraceId) grp.traceIds.add(resolvedTraceId);
    if (entry.threadName) grp.threadNames.add(entry.threadName);
    if (meta.topFrame && !grp.topFrame) grp.topFrame = meta.topFrame;
    if (meta.errorId && !grp.errorId) grp.errorId = meta.errorId;
    if (meta.logger && !grp.logger) grp.logger = meta.logger;
    if (entry.isRootCause) grp.hasRootCauseEntry = true;

    if (entry.parsedTimeMs !== undefined) {
      if (grp.firstSeenMs === undefined || entry.parsedTimeMs < grp.firstSeenMs) {
        grp.firstSeenMs = entry.parsedTimeMs;
        grp.firstSeen = entry.timestamp;
      }
      if (grp.lastSeenMs === undefined || entry.parsedTimeMs >= grp.lastSeenMs) {
        grp.lastSeenMs = entry.parsedTimeMs;
        grp.lastSeen = entry.timestamp;
      }
    } else if (entry.timestamp) {
      if (!grp.firstSeen) grp.firstSeen = entry.timestamp;
      grp.lastSeen = entry.timestamp;
    }

    // Prefer representative entry with richer stack trace (more rawLines)
    const curLines = grp.representativeEntry.rawLines?.length ?? 1;
    const newLines = entry.rawLines?.length ?? 1;
    if (newLines > curLines || (entry.isRootCause && !grp.representativeEntry.isRootCause)) {
      grp.representativeEntry = entry;
      grp.representativeTraceId = resolvedTraceId;
      grp.sampleMessage = meta.rawHeadline;
    }

    grp.entryIds.push(entry.id);
    grp.lineReferences.push({
      entryId: entry.id,
      sourceFile: entry.sourceFile || 'service.log',
      lineNumber: entry.lineNumber,
      traceId: resolvedTraceId,
      threadName: entry.threadName,
      service: entry.service,
      timestamp: entry.timestamp,
    });
  }

  const result: IssueGroup[] = [];
  for (const grp of groupsMap.values()) {
    const title = grp.normalizedMessage
      ? `${grp.exceptionType}: ${grp.normalizedMessage}`
      : grp.exceptionType;

    result.push({
      id: grp.id,
      fingerprint: grp.fingerprint,
      title,
      exceptionType: grp.exceptionType,
      normalizedMessage: grp.normalizedMessage,
      sampleMessage: grp.sampleMessage,
      topFrame: grp.topFrame,
      logger: grp.logger,
      errorId: grp.errorId,
      occurrences: grp.occurrences,
      services: Array.from(grp.services),
      sourceFiles: Array.from(grp.sourceFiles),
      traceIds: Array.from(grp.traceIds),
      threadNames: Array.from(grp.threadNames),
      firstSeen: grp.firstSeen,
      lastSeen: grp.lastSeen,
      firstSeenMs: grp.firstSeenMs,
      lastSeenMs: grp.lastSeenMs,
      representativeEntry: grp.representativeEntry,
      representativeTraceId: grp.representativeTraceId,
      entryIds: grp.entryIds,
      lineReferences: grp.lineReferences,
      isCascading: !grp.hasRootCauseEntry && grp.representativeEntry.isCascadingError,
    });
  }

  // Sort by highest occurrence count first, then root cause before cascading, then most recent timestamp
  result.sort((a, b) => {
    if (b.occurrences !== a.occurrences) return b.occurrences - a.occurrences;
    if (Boolean(a.isCascading) !== Boolean(b.isCascading)) return a.isCascading ? 1 : -1;
    return (b.lastSeenMs ?? 0) - (a.lastSeenMs ?? 0);
  });

  return result;
}
