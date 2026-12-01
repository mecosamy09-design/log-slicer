import { IssueGroup, LogEntry, Trace } from '../models/log-entry.model';
import { extractTraceDiagnosticSummary, parseCleanStackTrace } from './trace-diagnostics';

export type EvidenceDiagnosisType = 'NO_ISSUE' | 'CODE' | 'SERVER_CONFIG' | 'MIXED';

export interface EvidenceClassification {
  type: EvidenceDiagnosisType;
  confidence: 'high' | 'low';
  hasActionableIssue: boolean;
  origin: string;
  problemSummary: string;
  whySummary: string;
  steps: string[];
  severity: 'critical' | 'warning' | 'healthy';
  signals: string[];
}

const CODE_EXCEPTION_RE =
  /\b(NullPointerException|ClassCastException|IllegalArgumentException|IllegalStateException|ValidationException|BusinessException|MethodArgumentNotValidException|ConstraintViolationException|JsonMappingException|SerializationException|DataIntegrityViolationException|HttpMessageNotReadableException)\b/i;

const SERVER_EXCEPTION_RE =
  /\b(SocketTimeoutException|ConnectException|ConnectionRefused|Connection refused|Connection timed out|UnknownHostException|SSLHandshakeException|CannotGetJdbcConnectionException|PoolExhaustedException|OutOfMemoryError|RejectedExecutionException|ResourceAccessException)\b/i;

const SERVER_HTTP_RE = /\b(502\s+Bad Gateway|503\s+Service Unavailable|504\s+Gateway Timeout|HTTP\s+502|HTTP\s+503|HTTP\s+504)\b/i;

const SERVER_INFRA_RE =
  /hikaripool|connection is not available|outofmemory|thread pool.*exhaust|broker.*unavailable|read timed out|i\/o timeout/i;

const APP_FRAME_RE = /\b(at\s+)?((?:com\.fawry|c\.f)[\w.$]+)\b/i;

function corpusForEvidence(
  trace: Trace,
  targetEntry?: LogEntry,
  issue?: IssueGroup
): string {
  if (issue) {
    const rep = issue.representativeEntry;
    return [
      issue.exceptionType,
      issue.sampleMessage,
      issue.normalizedMessage,
      rep?.message,
      ...(rep?.rawLines || []),
    ]
      .filter(Boolean)
      .join('\n')
      .toLowerCase();
  }
  if (targetEntry) {
    return (targetEntry.message + '\n' + (targetEntry.rawLines?.join('\n') || '')).toLowerCase();
  }
  return trace.entries.map((e) => e.message + '\n' + (e.rawLines?.join('\n') || '')).join('\n').toLowerCase();
}

function hasAppStackFrame(text: string): boolean {
  return APP_FRAME_RE.test(text) || /\bat\s+com\.fawry\./i.test(text) || /\bat\s+c\.f\./i.test(text);
}

function detectSignals(corpus: string, trace: Trace, targetEntry?: LogEntry): { code: string[]; server: string[] } {
  const code: string[] = [];
  const server: string[] = [];

  if (CODE_EXCEPTION_RE.test(corpus)) code.push('application_exception');
  if (trace.hasN1 || trace.n1Patterns.length > 0) code.push('n1_bottleneck');
  if (hasAppStackFrame(corpus)) code.push('application_stack_frame');

  if (SERVER_EXCEPTION_RE.test(corpus)) server.push('infra_exception');
  if (SERVER_HTTP_RE.test(corpus)) server.push('upstream_http_5xx');
  if (SERVER_INFRA_RE.test(corpus)) server.push('infra_runtime');

  const summary = extractTraceDiagnosticSummary(trace);
  if (summary.httpCalls.some((h) => h.isError && (h.statusCode ?? 0) >= 502)) {
    server.push('failed_gateway_hop');
  }
  if (summary.totalErrors > 0 && targetEntry?.level !== 'ERROR' && targetEntry?.level !== 'FATAL') {
    // errors exist elsewhere in trace
  }

  return { code, server };
}

function resolveOrigin(trace: Trace, targetEntry?: LogEntry, issue?: IssueGroup): string {
  if (issue?.topFrame) return issue.topFrame;
  const entry = targetEntry ?? trace.entries.find((e) => e.isRootCause || e.level === 'ERROR' || e.level === 'FATAL');
  if (entry?.rawLines?.length) {
    const cleaned = parseCleanStackTrace(entry.rawLines);
    const appFrame = cleaned.groups
      .filter((g) => g.isAppGroup)
      .flatMap((g) => g.frames)[0];
    if (appFrame?.className && appFrame.methodName) {
      const line = appFrame.lineNumber ? `:${appFrame.lineNumber}` : '';
      const file = appFrame.fileName ? ` (${appFrame.fileName}${line})` : '';
      return `${appFrame.className}.${appFrame.methodName}${file}`;
    }
  }
  if (entry) {
    return entry.sourceFile
      ? `${entry.sourceFile}:L${entry.lineNumber}`
      : `${entry.service} (L${entry.lineNumber})`;
  }
  return trace.services[0] || trace.traceId;
}

export function classifyDiagnosisFromEvidence(
  trace: Trace,
  opts?: { targetEntry?: LogEntry; issue?: IssueGroup; lang?: 'en' | 'ar' }
): EvidenceClassification {
  const lang = opts?.lang ?? 'en';
  const issue = opts?.issue;
  const targetEntry = opts?.targetEntry;
  const summary = extractTraceDiagnosticSummary(trace);
  const corpus = corpusForEvidence(trace, targetEntry, issue);
  const { code, server } = detectSignals(corpus, trace, targetEntry);
  const origin = resolveOrigin(trace, targetEntry, issue);

  const targetIsError = targetEntry?.level === 'ERROR' || targetEntry?.level === 'FATAL';

  if (
    targetEntry &&
    !targetIsError &&
    !targetEntry.isRootCause &&
    !CODE_EXCEPTION_RE.test(targetEntry.message) &&
    !SERVER_EXCEPTION_RE.test(targetEntry.message) &&
    !SERVER_INFRA_RE.test(targetEntry.message)
  ) {
    const problem =
      lang === 'ar'
        ? `السطر L${targetEntry.lineNumber} لا يحتوي على خطأ أو استثناء في السجل المحدد.`
        : `Line L${targetEntry.lineNumber} shows no error or exception in the selected log entry.`;
    const why =
      lang === 'ar'
        ? 'الحدث المحدد يبدو طبيعياً؛ افتح سطر ERROR أو استثناء جذري للتشخيص.'
        : 'This selected event is normal; open an ERROR or root-cause line for defect diagnosis.';
    const steps =
      lang === 'ar'
        ? ['لا إجراء على هذا السطر — اختر سجل خطأ إن وجد.']
        : ['No action on this line — select an error entry if investigating a failure.'];
    return {
      type: 'NO_ISSUE',
      confidence: 'high',
      hasActionableIssue: false,
      origin: targetEntry.sourceFile
        ? `${targetEntry.sourceFile}:L${targetEntry.lineNumber}`
        : `${targetEntry.service} (L${targetEntry.lineNumber})`,
      problemSummary: problem,
      whySummary: why,
      steps,
      severity: 'healthy',
      signals: [],
    };
  }

  const traceHasErrors = trace.entries.some((e) => e.level === 'ERROR' || e.level === 'FATAL');
  const hasN1 = trace.hasN1 && trace.n1Patterns.length > 0;
  const hasFailedHop = summary.httpCalls.some((h) => h.isError);

  const hasActionableIssue = !!(
    issue ||
    targetIsError ||
    (targetEntry?.isRootCause) ||
    (!targetEntry && (traceHasErrors || hasFailedHop || hasN1))
  );

  const noIssueHealthy =
    !hasActionableIssue &&
    summary.verdict === 'HEALTHY' &&
    !traceHasErrors &&
    !hasFailedHop &&
    !hasN1;

  if (noIssueHealthy || (!hasActionableIssue && !issue)) {
    const problem =
      lang === 'ar'
        ? 'لا يوجد خطأ أو سبب جذري في السجلات/المسار المحدد.'
        : 'No error, failure, or actionable defect in the selected logs/trace.';
    const why =
      lang === 'ar'
        ? 'التنفيذ طبيعي: لا استثناءات غير معالجة ولا حالات HTTP فاشلة في الأدلة المتاحة.'
        : 'Execution appears normal: no unhandled exceptions or failed hops in the supplied evidence.';
    const steps =
      lang === 'ar'
        ? ['لا إجراء مطلوب — استمر في المراقبة الاعتيادية.']
        : ['No fix required — continue normal monitoring.'];

    return {
      type: 'NO_ISSUE',
      confidence: 'high',
      hasActionableIssue: false,
      origin: lang === 'ar' ? '— مسار سليم' : '— healthy trace',
      problemSummary: problem,
      whySummary: why,
      steps,
      severity: 'healthy',
      signals: [],
    };
  }

  let type: EvidenceDiagnosisType = 'MIXED';
  let confidence: 'high' | 'low' = 'low';
  if (code.length > 0 && server.length === 0) {
    type = 'CODE';
    confidence = 'high';
  } else if (server.length > 0 && code.length === 0) {
    type = 'SERVER_CONFIG';
    confidence = 'high';
  } else if (code.length > 0 && server.length > 0) {
    type = 'MIXED';
    confidence = 'high';
  } else if (hasN1) {
    type = 'CODE';
    confidence = 'high';
    code.push('n1_inferred');
  } else if (traceHasErrors || targetIsError) {
    type = hasAppStackFrame(corpus) ? 'CODE' : 'MIXED';
    confidence = 'low';
  } else if (hasFailedHop) {
    type = 'SERVER_CONFIG';
    confidence = 'low';
  }

  const n1 = trace.n1Patterns[0];
  const errEntry = targetEntry ?? trace.entries.find((e) => e.isRootCause || e.level === 'ERROR');

  let problemSummary = '';
  let whySummary = '';
  let steps: string[] = [];
  let severity: 'critical' | 'warning' | 'healthy' = traceHasErrors || targetIsError ? 'critical' : 'warning';

  if (issue) {
    problemSummary = `${issue.exceptionType} (${issue.occurrences}×)`;
    whySummary = issue.sampleMessage.slice(0, 200);
  } else if (n1 && (hasN1 || !targetEntry)) {
    problemSummary = `N+1 loop: ${n1.count}× ${n1.callType} (~${n1.wastedDurationMs}ms)`;
    whySummary =
      lang === 'ar'
        ? `تكرار استدعاءات ${n1.signature.slice(0, 120)} داخل ${n1.service}.`
        : `Repeated ${n1.signature.slice(0, 120)} in ${n1.service}.`;
    steps =
      lang === 'ar'
        ? ['اجمع الاستعلامات/الاستدعاءات في دفعة واحدة (JOIN FETCH أو batch).', 'أضف اختبار تكامل يحدّ عدد الاستعلامات.']
        : ['Batch related fetches (JOIN FETCH / batch API).', 'Add an integration test capping query count.'];
    severity = 'warning';
  } else if (errEntry) {
    problemSummary = `${errEntry.level} at L${errEntry.lineNumber} in ${errEntry.service}: ${errEntry.message.split('\n')[0].slice(0, 160)}`;
    whySummary = summary.rootCauseMessage || errEntry.message.split('\n')[0].slice(0, 200);
    steps =
      type === 'SERVER_CONFIG'
        ? lang === 'ar'
          ? ['تحقق من صحة الخدمة الهدف والشبكة/البوابة.', 'راجع مهلة الاتصال وحجم pool الاتصالات.', 'أعد المحاولة بعد استقرار البنية التحتية.']
          : ['Verify target service health, network, and gateway routes.', 'Review connection/time-out and pool sizing.', 'Retry after infrastructure is stable.']
        : lang === 'ar'
          ? ['أصلح السبب في إطار التطبيق الظاهر في الـ stack.', 'أضف تحققاً دفاعياً للمدخلات الحرجة.', 'أضف اختباراً يعيد نفس المسار.']
          : ['Fix the application frame cited in the stack trace.', 'Add defensive validation on the failing path.', 'Add a regression test for this execution path.'];
  }

  return {
    type,
    confidence,
    hasActionableIssue: true,
    origin,
    problemSummary,
    whySummary,
    steps,
    severity,
    signals: [...code, ...server],
  };
}

export function parseAiTypeToken(typeSec: string): EvidenceDiagnosisType | null {
  const t = typeSec.replace(/\s+/g, ' ').trim().toUpperCase();
  if (!t) return null;
  if (/NO[_\s-]*ISSUE|HEALTHY|لا\s*توجد/.test(t)) return 'NO_ISSUE';
  if (/MIXED|NEEDS[_\s-]*CHECK|SPLIT|UNCLEAR/.test(t)) return 'MIXED';
  if (/SERVER|INFRA|RUNTIME/.test(t)) return 'SERVER_CONFIG';
  if (/CODE|APPLICATION|APP/.test(t)) return 'CODE';
  return null;
}

export function reconcileDiagnosisType(
  evidence: EvidenceClassification,
  modelType: EvidenceDiagnosisType
): EvidenceDiagnosisType {
  if (!evidence.hasActionableIssue) {
    return 'NO_ISSUE';
  }
  if (evidence.confidence === 'high' && evidence.type !== 'MIXED') {
    if (modelType === 'NO_ISSUE') {
      return evidence.type;
    }
    if (modelType !== evidence.type && modelType !== 'MIXED') {
      return evidence.type;
    }
  }
  return modelType;
}