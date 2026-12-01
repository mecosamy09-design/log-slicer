export type DiagnosisType = 'NO_ISSUE' | 'CODE' | 'SERVER_CONFIG' | 'MIXED';

export interface TraceDiagnosis {
  traceId: string;
  type: DiagnosisType;
  origin: string;
  problem?: string;
  rootCause: string;
  steps: string[];
  severity: 'critical' | 'warning' | 'healthy';
  tldr: string;
  failingService: string;
  codeOrigin: string;
  errorOrBottleneckType: string;
  rootCauseSteps: string[];
  fixExplanation: string;
  fixCode: string;
  rawResponse?: string;
  timestamp: number;
  activeSection?:
    | 'type'
    | 'origin'
    | 'problem'
    | 'why'
    | 'how_to_fix'
    | 'root_cause'
    | 'steps'
    | 'verdict'
    | 'trigger'
    | 'analysis'
    | 'fix'
    | 'none';
  isLiveStreaming?: boolean;
}

export type CallType = 'DB_QUERY' | 'HTTP_CALL' | 'NONE';

export type Severity = 'WARNING' | 'CRITICAL';

export type LogLevel = 'TRACE' | 'DEBUG' | 'INFO' | 'WARN' | 'ERROR' | 'FATAL' | 'UNKNOWN';

export interface CleanedFrame {
  raw: string;
  isAppFrame: boolean; // com.fawry.* or c.f.*
  className?: string;
  methodName?: string;
  fileName?: string;
  lineNumber?: number;
}

export interface StackTraceGroup {
  isAppGroup: boolean;
  frames: CleanedFrame[];
  isExpanded?: boolean;
}

export interface CleanedStackTrace {
  deepestCauseHeader?: string; // Hoisted deepest Caused by: exception
  rootExceptionClass?: string;
  originalMessage: string;
  groups: StackTraceGroup[];
  allRawLines: string[];
}

export interface BusinessContextItem {
  key: string;
  label: string;
  value: string;
  icon: string;
}

export interface RepetitiveBurst {
  signature: string;
  service: string;
  loggerName?: string;
  count: number;
  totalLines: number;
  firstLineNumber: number;
  lastLineNumber: number;
  entries: LogEntry[];
  isExpanded: boolean;
}

export interface LogEntry {
  id: string;
  sourceFile?: string; // name of the log file this line came from
  lineNumber: number;
  endLineNumber: number;
  timestamp?: string;
  parsedTimeMs?: number;
  hasTimestamp: boolean;
  level: LogLevel;
  service: string;
  traceId?: string;
  spanId?: string;
  asyncId?: string;
  threadName?: string;
  logger?: string;
  message: string;
  rawLines: string[];
  durationMs?: number;
  hasDuration: boolean;
  isSql: boolean;
  isHttp: boolean;
  callType: CallType;
  normalizedSignature?: string;
  isNoise: boolean;
  noiseReason?: string;
  isRootCause?: boolean;
  isCascadingError?: boolean;
  isSignalEntry?: boolean;
  cleanedStackTrace?: CleanedStackTrace;
  issueId?: string;
  issueFingerprint?: string;
}

export interface LiveStreamRow {
  id: string;
  batchId: number;
  lineNumber: number;
  timestamp?: string;
  parsedTimeMs?: number;
  level: LogLevel;
  service: string;
  traceId?: string;
  message: string;
  rawLines: string[];
}

export interface IssueLineReference {
  entryId: string;
  sourceFile: string;
  lineNumber: number;
  traceId: string;
  threadName?: string;
  service: string;
  timestamp?: string;
}

export interface IssueGroup {
  id: string;
  fingerprint: string;
  title: string;
  exceptionType: string;
  normalizedMessage: string;
  sampleMessage: string;
  topFrame?: string;
  logger?: string;
  errorId?: string;
  occurrences: number;
  services: string[];
  sourceFiles: string[];
  traceIds: string[];
  threadNames: string[];
  firstSeen?: string;
  lastSeen?: string;
  firstSeenMs?: number;
  lastSeenMs?: number;
  representativeEntry: LogEntry;
  representativeTraceId: string;
  entryIds: string[];
  lineReferences: IssueLineReference[];
  isCascading?: boolean;
}

export interface N1Pattern {
  id: string;
  traceId: string;
  service: string;
  callType: CallType;
  severity: Severity;
  signature: string;
  sample: string;
  count: number;
  wastedDurationMs: number;
  percentageOfTrace: number;
  lineNumbers: number[];
  firstSeen?: string;
  lastSeen?: string;
}

export interface WaterfallStep {
  index: number;
  entry: LogEntry;
  deltaMs: number;
  offsetMs: number;
  relativePercent: number; // width percentage inside trace duration
  offsetPercent: number;   // left offset percentage
  isBlockingStep: boolean; // delta > 100ms
  isFoldedGroup?: boolean;
  foldedSignature?: string;
  foldedCount?: number;
  foldedWastedMs?: number;
  foldedEntries?: LogEntry[];
  isExpanded?: boolean;
  // Enhanced repetitive burst folding:
  isRepetitiveBurst?: boolean;
  burstDescription?: string;
  burstEntries?: LogEntry[];
  burstCount?: number;
  burstTotalLines?: number;
  // Error classification:
  isRootCause?: boolean;
  isCascadingError?: boolean;
  // Signal-only filter tag:
  isSignalEntry?: boolean;
}

export interface FileTraceContribution {
  fileName: string;
  service: string;
  logCount: number;
  firstTimestamp?: string;
  lastTimestamp?: string;
  durationMs: number;
  percentageOfTrace: number;
  hasN1: boolean;
  n1Count: number;
  firstLineNumber: number;
  lastLineNumber: number;
}

export interface Trace {
  traceId: string;
  entries: LogEntry[];
  startTime?: string;
  endTime?: string;
  durationMs: number;
  services: string[];
  serviceHops: string[];
  sourceFiles: string[];
  fileHops: string[];
  fileContributions: FileTraceContribution[];
  n1Patterns: N1Pattern[];
  hasN1: boolean;
  logCount: number;
  waterfallSteps: WaterfallStep[];
  criticalCount: number;
  warningCount: number;
  asyncIds?: string[];
  threadNames?: string[];
}

export interface UploadedLogFile {
  id: string;
  name: string;
  size: number;
  sizeFormatted: string;
  lineCount: number;
  content: string;
  detectedService?: string;
}

export interface CrossFileCorrelation {
  traceId: string;
  trace: Trace;
  allLoadedFiles: string[];
  touchedFiles: FileTraceContribution[];
  untouchedFiles: string[];
  fileTransitionHops: string[];
  interleavedEntries: LogEntry[];
  dominantFile: string;
  totalDurationMs: number;
}

export interface NoiseFilterConfig {
  healthAndMetrics: boolean;
  securityAndAuth: boolean;
  corsPreflight: boolean;
  customIgnore: string[];
}

export interface ReportSummary {
  totalLinesProcessed: number;
  parsedEntries: number;
  filteredNoiseLines: number;
  filteredPercentage: number;
  totalTraces: number;
  untracedEntries: number;
  n1PatternsCount: number;
  totalWastedMs: number;
  loadedFilesCount: number;
  loadedFileNames: string[];
  totalErrorEntries?: number;
  issueGroupsCount?: number;
}

export interface AnalysisReport {
  summary: ReportSummary;
  n1Patterns: N1Pattern[];
  traces: Trace[];
  traceMap?: Record<string, Trace>;
  slowestTraces: Trace[];
  untracedEntries: LogEntry[];
  loadedFiles: string[];
  issueGroups?: IssueGroup[];
}

export type WorkerRequest =
  | {
      action: 'analyze';
      rawText?: string;
      rawFiles?: { fileName: string; content: string }[];
      noiseConfig: NoiseFilterConfig;
      n1Threshold?: number;
    }
  | {
      action: 'analyzeLive';
      rawFiles: { fileName: string; content: string }[];
      noiseConfig: NoiseFilterConfig;
      n1Threshold?: number;
      liveSessionId: number;
    }
  | {
      action: 'reFilter';
      noiseConfig: NoiseFilterConfig;
      n1Threshold?: number;
    };

export type WorkerResponse =
  | {
      type: 'progress';
      progress: number;
      linesProcessed: number;
      currentStatus: string;
      live?: boolean;
    }
  | {
      type: 'complete';
      report: AnalysisReport;
      live?: boolean;
      liveSessionId?: number;
      newEntries?: LogEntry[];
    }
  | {
      type: 'error';
      message: string;
      live?: boolean;
    };
