import { Injectable, computed, inject, signal } from '@angular/core';
import {
  AnalysisReport,
  BusinessContextItem,
  CrossFileCorrelation,
  FileTraceContribution,
  LogEntry,
  N1Pattern,
  NoiseFilterConfig,
  Trace,
  UploadedLogFile,
  WorkerRequest,
  WorkerResponse,
} from '../models/log-entry.model';
import { MULTI_SERVICE_FILES, SAMPLE_LOGS } from '../mocks/sample-logs.mock';
import { analyzeLogs, analyzeMultiFiles, reFilterCachedLogs } from '../workers/log-analyzer.worker';
import {
  BUSINESS_CONTEXT_PATTERNS,
  extractBusinessContext,
  extractEntryBusinessContext,
} from '../utils/trace-diagnostics';
import { LogPersistenceService } from './log-persistence.service';
import { AiExplainerService } from './ai-explainer.service';
import {
  ScopedErrorResult,
  ScopedFilterState,
  ScopedFilterType,
  buildScopedErrorIndex,
  computeScopedErrors,
} from '../utils/scoped-error-filter';

export interface ActiveSupplierContextFilter {
  key: 'supplierId' | 'beId';
  label: string;
  value: string;
  icon: string;
  linkedSupplierId?: string;
  linkedBeId?: string;
}

export interface ContextDropdownOption {
  value: string;
  traceCount: number;
  inCurrentTrace: boolean;
}

export interface ContextDropdownGroup {
  key: string;
  label: string;
  shortLabel: string;
  icon: string;
  selectedValue: string;
  currentTraceValues: string[];
  options: ContextDropdownOption[];
}

export interface SmartTraceSuggestion {
  traceId: string;
  category: 'error' | 'multihop' | 'n1' | 'slow' | 'async';
  label: string;
  detail: string;
  badgeText: string;
  badgeClass: string;
  icon: string;
  asyncId?: string;
  threadName?: string;
}

export function detectServiceFromFileNameOrContent(fileName: string, content?: string): string {
  if (content) {
    const sleuthMatch = content.match(/\[([a-zA-Z0-9_\-.]+),[a-zA-Z0-9_-]*,/);
    if (sleuthMatch && sleuthMatch[1] && sleuthMatch[1] !== 'unknown') {
      return sleuthMatch[1];
    }
  }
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

@Injectable({
  providedIn: 'root',
})
export class LogAnalyzerService {
  private worker: Worker | null = null;
  private fallbackRawEntries: LogEntry[] = [];
  private fallbackTotalLines = 0;
  private fallbackFileNames: string[] = [];

  // State Signals
  readonly status = signal<'idle' | 'parsing' | 'ready' | 'error'>('idle');
  readonly progress = signal<number>(0);
  readonly progressMessage = signal<string>('');
  readonly error = signal<string | null>(null);
  readonly report = signal<AnalysisReport | null>(null);

  // Active navigation view: 'crossfile' (Distributed Trace Reconstruction - Primary Feature) vs 'explorer' (waterfall & N+1) vs 'settings'
  readonly activeView = signal<'explorer' | 'crossfile' | 'scoped' | 'settings'>('crossfile');
  readonly previousLogView = signal<'explorer' | 'crossfile' | 'scoped'>('crossfile');

  // Modal / Ingestion View state
  readonly isIngestionModalOpen = signal<boolean>(false);
  readonly uploadedFiles = signal<UploadedLogFile[]>([]);

  // Active Trace selection
  readonly selectedTraceId = signal<string | null>(null);
  readonly targetLogLine = signal<number | null>(null);

  // Sidebar Visibility State (persisted in localStorage)
  readonly isSidebarOpen = signal<boolean>(this.loadSidebarState());

  // Cross-File Trace Correlation Signal
  readonly crossFileTraceId = signal<string>('');

  // Filter & Sorting Signals
  readonly filterQuery = signal<string>('');
  readonly sortOption = signal<'slowest' | 'n1' | 'logs'>('slowest');
  readonly n1OnlyFilter = signal<boolean>(false);
  readonly selectedService = signal<string>('all');
  readonly selectedFileFilter = signal<string>('all');
  readonly activeSupplierFilter = signal<ActiveSupplierContextFilter | null>(null);
  readonly activeContextFilters = signal<Record<string, string>>({});
  readonly contextFilterLineScope = signal<'matching_lines' | 'full_trace'>('matching_lines');

  // Targeted Scoped Error Filter (set from the header bar, can be entered before any file is loaded)
  readonly scopedFilterType = signal<ScopedFilterType>('auto');
  readonly scopedFilterValue = signal<string>('');
  readonly scopedErrorsOnly = signal<boolean>(true);

  readonly scopedFilter = computed<ScopedFilterState | null>(() => {
    const value = this.scopedFilterValue().trim();
    if (!value) return null;
    return { type: this.scopedFilterType(), value, errorsOnly: this.scopedErrorsOnly() };
  });

  // O(1) lookup index, rebuilt only when the report changes
  private readonly scopedErrorIndex = computed(() => buildScopedErrorIndex(this.report()));

  readonly scopedResult = computed<ScopedErrorResult>(() =>
    computeScopedErrors(this.scopedErrorIndex(), this.scopedFilter())
  );

  setScopedFilter(patch: Partial<ScopedFilterState>): void {
    if (patch.type !== undefined) this.scopedFilterType.set(patch.type);
    if (patch.errorsOnly !== undefined) this.scopedErrorsOnly.set(patch.errorsOnly);
    if (patch.value !== undefined) {
      if (!this.scopedFilterValue().trim() && patch.value.trim() && patch.errorsOnly === undefined) {
        this.scopedErrorsOnly.set(true); // active by default when a target is first entered
      }
      this.scopedFilterValue.set(patch.value);
    }
    if (this.scopedFilter() && this.report() && this.activeView() !== 'scoped') {
      this.setActiveView('scoped');
    }
  }

  clearScopedFilter(): void {
    this.scopedFilterValue.set('');
    this.scopedFilterType.set('auto');
    this.scopedErrorsOnly.set(true);
    if (this.activeView() === 'scoped') this.setActiveView(this.previousLogView() === 'scoped' ? 'explorer' : this.previousLogView());
  }

  // Noise Filter Configuration
  readonly noiseConfig = signal<NoiseFilterConfig>({
    healthAndMetrics: true,
    securityAndAuth: true,
    corsPreflight: true,
    customIgnore: [],
  });

  // Pre-indexed O(1) trace lookup map computed on report change
  readonly traceMap = computed<Map<string, Trace>>(() => {
    const rep = this.report();
    const map = new Map<string, Trace>();
    if (!rep) return map;
    if (rep.traceMap) {
      for (const [k, v] of Object.entries(rep.traceMap)) {
        map.set(k, v);
      }
    } else {
      for (const t of rep.traces) {
        map.set(t.traceId, t);
      }
    }
    return map;
  });

  // Computed: currently active trace object in explorer (Instant O(1) lookup)
  readonly selectedTrace = computed<Trace | null>(() => {
    const traceId = this.selectedTraceId();
    if (!traceId) return null;
    return this.traceMap().get(traceId) ?? null;
  });

  // Computed: list of unique microservices in current report
  readonly availableServices = computed<string[]>(() => {
    const rep = this.report();
    if (!rep) return [];
    const set = new Set<string>();
    for (const t of rep.traces) {
      for (const s of t.services) {
        set.add(s);
      }
    }
    return Array.from(set).sort();
  });

  // Pre-indexed O(1) Domain Business Context -> Trace IDs & Entry IDs lookup map across all context keys
  private readonly businessContextIndex = computed(() => {
    const rep = this.report();
    const byKeyAndValue = new Map<string, Map<string, Set<string>>>();
    const entryIdsByKeyAndValue = new Map<string, Set<string>>();
    const traceValuesByKey = new Map<string, Map<string, string[]>>();
    const bySupplierId = new Map<string, Set<string>>();
    const byBeId = new Map<string, Set<string>>();
    const supplierToBeIds = new Map<string, Set<string>>();
    const beIdToSuppliers = new Map<string, Set<string>>();

    if (!rep) {
      return {
        byKeyAndValue,
        entryIdsByKeyAndValue,
        traceValuesByKey,
        bySupplierId,
        byBeId,
        supplierToBeIds,
        beIdToSuppliers,
      };
    }

    for (const trace of rep.traces) {
      const traceSuppliers: string[] = [];
      const traceBeIds: string[] = [];
      const perTraceKeyMap = new Map<string, string[]>();
      traceValuesByKey.set(trace.traceId, perTraceKeyMap);

      for (const entry of trace.entries) {
        const entryItems = extractEntryBusinessContext(entry);
        for (const item of entryItems) {
          // Record entry-level match
          const pairKey = `${item.key}:${item.value}`;
          let entrySet = entryIdsByKeyAndValue.get(pairKey);
          if (!entrySet) {
            entrySet = new Set<string>();
            entryIdsByKeyAndValue.set(pairKey, entrySet);
          }
          entrySet.add(entry.id);

          // Record per-trace unique values
          let tVals = perTraceKeyMap.get(item.key);
          if (!tVals) {
            tVals = [];
            perTraceKeyMap.set(item.key, tVals);
          }
          if (!tVals.includes(item.value)) {
            tVals.push(item.value);
          }

          // Record global key -> value -> traceId set
          let valMap = byKeyAndValue.get(item.key);
          if (!valMap) {
            valMap = new Map<string, Set<string>>();
            byKeyAndValue.set(item.key, valMap);
          }
          let traceSet = valMap.get(item.value);
          if (!traceSet) {
            traceSet = new Set<string>();
            valMap.set(item.value, traceSet);
          }
          traceSet.add(trace.traceId);

          if (item.key === 'supplierId') {
            if (!traceSuppliers.includes(item.value)) traceSuppliers.push(item.value);
            let sSet = bySupplierId.get(item.value);
            if (!sSet) {
              sSet = new Set<string>();
              bySupplierId.set(item.value, sSet);
            }
            sSet.add(trace.traceId);
          } else if (item.key === 'beId') {
            if (!traceBeIds.includes(item.value)) traceBeIds.push(item.value);
            let bSet = byBeId.get(item.value);
            if (!bSet) {
              bSet = new Set<string>();
              byBeId.set(item.value, bSet);
            }
            bSet.add(trace.traceId);
          }
        }
      }

      for (const sup of traceSuppliers) {
        for (const be of traceBeIds) {
          let beSet = supplierToBeIds.get(sup);
          if (!beSet) {
            beSet = new Set<string>();
            supplierToBeIds.set(sup, beSet);
          }
          beSet.add(be);

          let supSet = beIdToSuppliers.get(be);
          if (!supSet) {
            supSet = new Set<string>();
            beIdToSuppliers.set(be, supSet);
          }
          supSet.add(sup);
        }
      }
    }

    return {
      byKeyAndValue,
      entryIdsByKeyAndValue,
      traceValuesByKey,
      bySupplierId,
      byBeId,
      supplierToBeIds,
      beIdToSuppliers,
    };
  });

  readonly hasActiveContextFilters = computed<boolean>(() => {
    return Object.keys(this.activeContextFilters()).length > 0 || this.activeSupplierFilter() !== null;
  });

  readonly activeContextFilterList = computed<{ key: string; label: string; icon: string; value: string }[]>(() => {
    const map = { ...this.activeContextFilters() };
    const sup = this.activeSupplierFilter();
    if (sup && !map[sup.key]) {
      map[sup.key] = sup.value;
    }
    return Object.entries(map)
      .filter(([, v]) => !!v)
      .map(([key, value]) => {
        const def = BUSINESS_CONTEXT_PATTERNS.find((p) => p.key === key);
        return {
          key,
          label: def?.shortLabel || def?.label || key,
          icon: def?.icon || 'label',
          value,
        };
      });
  });

  readonly contextFilteredTraceIds = computed<Set<string> | null>(() => {
    const filters = this.activeContextFilterList();
    if (filters.length === 0) return null;

    let intersection: Set<string> | null = null;
    for (const f of filters) {
      const ids = this.getTraceIdsForContext(f.key, f.value);
      if (intersection === null) {
        intersection = new Set<string>(ids);
      } else {
        const next = new Set<string>();
        for (const id of intersection) {
          if (ids.has(id)) next.add(id);
        }
        intersection = next;
      }
    }
    return intersection ?? new Set<string>();
  });

  // Computed: filtered & sorted trace list for left master pane
  readonly filteredTraces = computed<Trace[]>(() => {
    const rep = this.report();
    if (!rep) return [];

    let list = [...rep.traces];
    if (this.scopedFilter()) {
      const ids = this.scopedResult().traceIds;
      list = list.filter((t) => ids.has(t.traceId));
    }
    const ctxAllowedIds = this.contextFilteredTraceIds();
    const q = this.filterQuery().trim().toLowerCase();
    const n1Only = this.n1OnlyFilter();
    const svc = this.selectedService();

    const fileFilter = this.selectedFileFilter();

    if (ctxAllowedIds !== null) {
      list = list.filter((t) => ctxAllowedIds.has(t.traceId));
    }

    if (fileFilter !== 'all') {
      list = list.filter((t) => t.sourceFiles && t.sourceFiles.includes(fileFilter));
    }

    if (n1Only) {
      list = list.filter((t) => t.hasN1);
    }

    if (svc !== 'all') {
      list = list.filter((t) => t.services.includes(svc));
    }

    if (q) {
      list = list.filter((t) => {
        if (t.traceId.toLowerCase().includes(q)) return true;
        if (t.services.some((s) => s.toLowerCase().includes(q))) return true;
        if (t.sourceFiles.some((f) => f.toLowerCase().includes(q))) return true;
        if (t.entries.some((e) => e.message.toLowerCase().includes(q))) return true;
        return false;
      });
    }

    const sort = this.sortOption();
    if (sort === 'slowest') {
      list.sort((a, b) => b.durationMs - a.durationMs);
    } else if (sort === 'n1') {
      list.sort((a, b) => {
        const aN1 = a.criticalCount * 2 + a.warningCount;
        const bN1 = b.criticalCount * 2 + b.warningCount;
        if (bN1 !== aN1) return bN1 - aN1;
        return b.durationMs - a.durationMs;
      });
    } else if (sort === 'logs') {
      list.sort((a, b) => b.logCount - a.logCount);
    }

    return list;
  });

  // Computed: Cross-File Trace Correlation analysis for crossFileTraceId()
  // Supports searching across log files by trace_id OR async_id OR threadName
  readonly crossFileCorrelation = computed<CrossFileCorrelation | null>(() => {
    const rep = this.report();
    const query = this.crossFileTraceId().trim();
    if (!rep || !query) return null;

    // 1. Direct exact match by traceId
    let trace = rep.traces.find((t) => t.traceId === query);

    // 2. If not found, search by asyncId in traces or log entries
    if (!trace) {
      trace = rep.traces.find((t) =>
        t.asyncIds?.some((a) => a === query || a.toLowerCase() === query.toLowerCase()) ||
        t.entries.some((e) => e.asyncId === query || e.spanId === query)
      );
    }

    // 3. If not found, search by threadName
    if (!trace) {
      trace = rep.traces.find((t) =>
        t.threadNames?.some((th) => th === query || th.toLowerCase() === query.toLowerCase()) ||
        t.entries.some((e) => e.threadName === query)
      );
    }

    // 4. Case-insensitive substring match on traceId, asyncId, or threadName
    if (!trace) {
      const qLower = query.toLowerCase();
      trace = rep.traces.find((t) =>
        t.traceId.toLowerCase().includes(qLower) ||
        t.asyncIds?.some((a) => a.toLowerCase().includes(qLower)) ||
        t.threadNames?.some((th) => th.toLowerCase().includes(qLower))
      );
    }

    if (!trace) return null;

    const allLoaded = rep.loadedFiles;
    const touched = trace.fileContributions;
    const touchedNames = new Set(touched.map((c) => c.fileName));
    const untouched = allLoaded.filter((f) => !touchedNames.has(f));

    // Determine dominant file (accounted for highest latency)
    let dominant = touched[0]?.fileName || 'unknown';
    let maxDur = 0;
    for (const c of touched) {
      if (c.durationMs > maxDur) {
        maxDur = c.durationMs;
        dominant = c.fileName;
      }
    }

    return {
      traceId: trace.traceId,
      trace,
      allLoadedFiles: allLoaded,
      touchedFiles: touched,
      untouchedFiles: untouched,
      fileTransitionHops: trace.fileHops,
      interleavedEntries: trace.entries,
      dominantFile: dominant,
      totalDurationMs: trace.durationMs,
    };
  });

  // Computed: Smart quick-pick suggestions for Trace IDs (Errors, Async workers, Multi-Hop Sleuth, N+1)
  // Highly optimized (<1ms) to eliminate routing and change detection lag
  readonly smartTraceSuggestions = computed<SmartTraceSuggestion[]>(() => {
    const rep = this.report();
    if (!rep) return [];

    const fileFilter = this.selectedFileFilter();
    const ctxAllowedIds = this.contextFilteredTraceIds();
    let pool = rep.traces;
    if (ctxAllowedIds !== null) {
      pool = pool.filter((t) => ctxAllowedIds.has(t.traceId));
    }
    if (fileFilter !== 'all') {
      pool = pool.filter((t) => t.sourceFiles && t.sourceFiles.includes(fileFilter));
    }

    const suggestions: SmartTraceSuggestion[] = [];
    const seen = new Set<string>();

    // 1. Error traces (pre-filtered by t.criticalCount > 0 or t.warningCount > 0)
    for (const t of pool) {
      if (seen.has(t.traceId)) continue;
      if (t.criticalCount > 0) {
        seen.add(t.traceId);
        suggestions.push({
          traceId: t.traceId,
          category: 'error',
          label: t.traceId,
          detail: t.services.length > 1 ? `${t.services.join(' › ')} (${t.criticalCount} errors)` : `${t.criticalCount} critical errors`,
          badgeText: `${t.criticalCount} Critical`,
          badgeClass: 'badge-severity-error',
          icon: 'error_outline',
        });
        if (suggestions.length >= 4) break;
      }
    }

    // 2. Traces with detected Async IDs / Thread workers (Spring Sleuth Async, Executor threads)
    for (const t of pool) {
      if (seen.has(t.traceId)) continue;
      if (t.asyncIds && t.asyncIds.length > 0) {
        seen.add(t.traceId);
        const asyncId = t.asyncIds[0];
        suggestions.push({
          traceId: t.traceId,
          category: 'async',
          label: t.traceId,
          detail: `Async Worker: ${asyncId} (${t.services.join(' › ')})`,
          badgeText: `Async: ${asyncId.length > 12 ? asyncId.slice(0, 10) + '…' : asyncId}`,
          badgeClass: 'badge-severity-info',
          icon: 'alt_route',
          asyncId,
        });
        if (suggestions.filter((s) => s.category === 'async').length >= 3) break;
      }
    }

    // 3. Multi-service hop traces (Spring Boot Sleuth microservice flows)
    for (const t of pool) {
      if (seen.has(t.traceId)) continue;
      if (t.services.length > 1) {
        seen.add(t.traceId);
        suggestions.push({
          traceId: t.traceId,
          category: 'multihop',
          label: t.traceId,
          detail: `${t.services.join(' › ')} (${t.durationMs}ms)`,
          badgeText: `${t.services.length} Microservices`,
          badgeClass: 'badge-severity-info',
          icon: 'hub',
        });
        if (suggestions.filter((s) => s.category === 'multihop').length >= 4) break;
      }
    }

    // 4. N+1 bottleneck traces
    for (const t of pool) {
      if (seen.has(t.traceId)) continue;
      if (t.hasN1) {
        seen.add(t.traceId);
        suggestions.push({
          traceId: t.traceId,
          category: 'n1',
          label: t.traceId,
          detail: `N+1 Query Bottleneck (${t.durationMs}ms)`,
          badgeText: 'N+1 Loop',
          badgeClass: 'badge-severity-warn',
          icon: 'repeat',
        });
        if (suggestions.filter((s) => s.category === 'n1').length >= 3) break;
      }
    }

    // 5. Fill remaining up to 10 with slowest traces
    for (const t of pool) {
      if (suggestions.length >= 10) break;
      if (seen.has(t.traceId)) continue;
      seen.add(t.traceId);
      suggestions.push({
        traceId: t.traceId,
        category: 'slow',
        label: t.traceId,
        detail: `${t.services.join(', ')} · ${t.durationMs}ms`,
        badgeText: `${t.durationMs}ms`,
        badgeClass: 'badge-severity-debug',
        icon: 'tag',
      });
    }

    return suggestions;
  });

  private readonly persistence = inject(LogPersistenceService);
  private readonly ai = inject(AiExplainerService);

  constructor() {
    this.initWorker();
    this.restoreSessionOrLoadDemo();
  }

  private async restoreSessionOrLoadDemo(): Promise<void> {
    try {
      const saved = await this.persistence.loadSession();
      if (saved && saved.report && saved.report.traces && saved.report.traces.length > 0) {
        this.uploadedFiles.set(saved.uploadedFiles || []);
        if (saved.noiseConfig) {
          this.noiseConfig.set(saved.noiseConfig);
        }
        this.report.set(saved.report);
        this.status.set('ready');
        this.selectedTraceId.set(saved.selectedTraceId);
        this.crossFileTraceId.set(saved.crossFileTraceId || saved.selectedTraceId || '');
        this.activeView.set(saved.activeView || 'crossfile');
        return;
      }
    } catch (err) {
      console.warn('[LogAnalyzer] Failed to restore session from IndexedDB:', err);
    }

    // Default to loading realistic multi-service Sleuth demo logs on fresh initial visit
    this.loadMultiServiceDemo();
  }

  private autoSaveSession(): void {
    const rep = this.report();
    if (!rep) return;
    this.persistence.saveSession({
      report: rep,
      uploadedFiles: this.uploadedFiles(),
      selectedTraceId: this.selectedTraceId(),
      crossFileTraceId: this.crossFileTraceId(),
      activeView: this.activeView(),
      noiseConfig: this.noiseConfig(),
      savedAt: Date.now(),
    });
  }

  private initWorker(): void {
    if (typeof Worker !== 'undefined') {
      try {
        this.worker = new Worker(
          new URL('../workers/log-analyzer.worker', import.meta.url),
          { type: 'module' }
        );

        this.worker.onmessage = ({ data }: MessageEvent<WorkerResponse>) => {
          if (data.type === 'progress') {
            this.progress.set(data.progress);
            this.progressMessage.set(data.currentStatus);
          } else if (data.type === 'complete') {
            this.onAnalysisComplete(data.report);
          } else if (data.type === 'error') {
            this.status.set('error');
            this.error.set(data.message);
          }
        };

        this.worker.onerror = (err) => {
          console.warn('Web Worker error, using fallback:', err);
          this.worker = null;
        };
      } catch (e) {
        console.warn('Unable to initialize Web Worker, using in-memory engine:', e);
        this.worker = null;
      }
    }
  }

  // Restore session state from a .logslicer.json snapshot bundle
  async restoreSnapshot(snapshot: any): Promise<boolean> {
    if (!snapshot || (!snapshot.trace && !snapshot.traceId)) {
      return false;
    }

    const trace: Trace = snapshot.trace;
    const traceId: string = snapshot.traceId || trace?.traceId;
    if (!traceId) return false;

    // 1. Restore uploaded files or create virtual file from trace entries
    if (Array.isArray(snapshot.rawFiles) && snapshot.rawFiles.length > 0) {
      const restoredFiles: UploadedLogFile[] = snapshot.rawFiles.map((rf: any, idx: number) => ({
        id: `restored-${Date.now()}-${idx}`,
        name: rf.fileName || rf.name || `service-${idx}.log`,
        size: (rf.content || '').length,
        sizeFormatted: this.formatBytes((rf.content || '').length),
        lineCount: (rf.content || '').split(/\r?\n/).length,
        content: rf.content || '',
        detectedService: rf.detectedService,
      }));
      this.uploadedFiles.set(restoredFiles);
    } else if (trace?.entries && trace.entries.length > 0) {
      const virtualContent = trace.entries.map((e) => e.rawLines?.join('\n') || e.message).join('\n');
      this.uploadedFiles.set([
        {
          id: `restored-snapshot-${Date.now()}`,
          name: `${traceId}.logslicer.log`,
          size: virtualContent.length,
          sizeFormatted: this.formatBytes(virtualContent.length),
          lineCount: trace.entries.length,
          content: virtualContent,
          detectedService: trace.services[0] || 'service',
        },
      ]);
    }

    // 2. Set or update the report containing this trace
    const existingReport = this.report();
    const traces = existingReport ? [...existingReport.traces] : [];
    const existingIdx = traces.findIndex((t) => t.traceId === traceId);
    if (existingIdx !== -1) {
      traces[existingIdx] = trace;
    } else {
      traces.unshift(trace);
    }

    const traceMap: Record<string, Trace> = { ...(existingReport?.traceMap || {}) };
    traceMap[traceId] = trace;

    this.report.set({
      summary: existingReport?.summary || {
        totalLinesProcessed: trace.logCount,
        parsedEntries: trace.logCount,
        filteredNoiseLines: 0,
        filteredPercentage: 0,
        totalTraces: traces.length,
        untracedEntries: 0,
        n1PatternsCount: trace.n1Patterns.length,
        totalWastedMs: trace.n1Patterns.reduce((acc, p) => acc + p.wastedDurationMs, 0),
        loadedFilesCount: this.uploadedFiles().length,
        loadedFileNames: this.uploadedFiles().map((f) => f.name),
      },
      n1Patterns: trace.n1Patterns,
      traces,
      traceMap,
      slowestTraces: [trace],
      untracedEntries: existingReport?.untracedEntries || [],
      loadedFiles: this.uploadedFiles().map((f) => f.name),
    });

    // 3. Select this trace
    this.selectedTraceId.set(traceId);
    this.crossFileTraceId.set(traceId);
    this.status.set('ready');
    this.closeIngestionModal();

    // 4. Restore AI chat history, diagnosis, and channel draft
    if (Array.isArray(snapshot.chatHistory) && snapshot.chatHistory.length > 0) {
      this.ai.chatMessages.set(snapshot.chatHistory);
    }
    if (snapshot.diagnosis) {
      this.ai.currentDiagnosis.set(snapshot.diagnosis);
      this.ai.diagnosesCache.update((m) => new Map(m).set(traceId, snapshot.diagnosis));
    }
    if (snapshot.channelDraft) {
      this.ai.activeChannelDraft.set(snapshot.channelDraft);
    }

    return true;
  }

  // Add multiple files from drag & drop or file chooser
  async addFiles(files: FileList | File[]): Promise<void> {
    const current = [...this.uploadedFiles()];
    let snapshotRestored = false;

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const text = await file.text();

      // Check if file is a .logslicer.json snapshot bundle
      if (file.name.endsWith('.logslicer.json') || file.name.endsWith('.json')) {
        try {
          const parsed = JSON.parse(text);
          if (parsed && (parsed.type === 'logslicer_snapshot' || (parsed.traceId && parsed.trace))) {
            const ok = await this.restoreSnapshot(parsed);
            if (ok) {
              snapshotRestored = true;
              continue;
            }
          }
        } catch {
          // not a JSON snapshot, treat as normal log file
        }
      }

      const lineCount = text.split(/\r?\n/).length;
      current.push({
        id: `file-${Date.now()}-${i}-${Math.random().toString(36).substring(2, 6)}`,
        name: file.name,
        size: file.size,
        sizeFormatted: this.formatBytes(file.size),
        lineCount,
        content: text,
        detectedService: detectServiceFromFileNameOrContent(file.name, text),
      });
    }

    if (current.length > 0 && !snapshotRestored) {
      this.uploadedFiles.set(current);
    }
  }

  removeUploadedFile(id: string): void {
    const remaining = this.uploadedFiles().filter((f) => f.id !== id);
    this.uploadedFiles.set(remaining);
    if (remaining.length > 0) {
      this.analyzeLoadedFiles();
    } else {
      this.reset();
    }
  }

  clearUploadedFiles(): void {
    this.uploadedFiles.set([]);
  }

  analyzeLoadedFiles(): void {
    const files = this.uploadedFiles();
    if (files.length === 0) return;

    this.status.set('parsing');
    this.progress.set(5);
    this.progressMessage.set(`Preparing ${files.length} log files for worker analysis...`);
    this.error.set(null);

    const payload = files.map((f) => ({ fileName: f.name, content: f.content }));

    if (this.worker) {
      const req: WorkerRequest = {
        action: 'analyze',
        rawFiles: payload,
        noiseConfig: this.noiseConfig(),
        n1Threshold: 5,
      };
      this.worker.postMessage(req);
    } else {
      setTimeout(() => {
        try {
          const { report, rawEntries, totalLines, loadedFiles } = analyzeMultiFiles(
            payload,
            this.noiseConfig(),
            5,
            (pct, _, status) => {
              this.progress.set(pct);
              this.progressMessage.set(status);
            }
          );
          this.fallbackRawEntries = rawEntries;
          this.fallbackTotalLines = totalLines;
          this.fallbackFileNames = loadedFiles;
          this.onAnalysisComplete(report);
        } catch (err: unknown) {
          this.status.set('error');
          this.error.set(err instanceof Error ? err.message : String(err));
        }
      }, 50);
    }
  }

  analyzeRawText(rawText: string, filename = 'pasted-snippet.log'): void {
    if (!rawText.trim()) return;

    this.uploadedFiles.set([
      {
        id: 'pasted-1',
        name: filename,
        size: rawText.length,
        sizeFormatted: this.formatBytes(rawText.length),
        lineCount: rawText.split(/\r?\n/).length,
        content: rawText,
        detectedService: detectServiceFromFileNameOrContent(filename, rawText),
      },
    ]);

    this.analyzeLoadedFiles();
  }

  loadSampleLogs(): void {
    this.analyzeRawText(SAMPLE_LOGS, 'sample-microservices.log');
  }

  // One-click Multi-Service Log Files Demo (Ordering + be-api + b2b-product-api + payment-service)
  loadMultiServiceDemo(): void {
    const files: UploadedLogFile[] = MULTI_SERVICE_FILES.map((f, i) => ({
      id: `demo-${i}-${f.fileName}`,
      name: f.fileName,
      size: f.content.length,
      sizeFormatted: this.formatBytes(f.content.length),
      lineCount: f.content.split(/\r?\n/).length,
      content: f.content,
      detectedService: detectServiceFromFileNameOrContent(f.fileName, f.content),
    }));

    this.uploadedFiles.set(files);
    this.activeView.set('crossfile');
    this.analyzeLoadedFiles();
  }

  updateNoiseFilter(configUpdate: Partial<NoiseFilterConfig>): void {
    const updated: NoiseFilterConfig = {
      ...this.noiseConfig(),
      ...configUpdate,
    };
    this.noiseConfig.set(updated);

    if (this.status() === 'ready') {
      if (this.worker) {
        const req: WorkerRequest = {
          action: 'reFilter',
          noiseConfig: updated,
          n1Threshold: 5,
        };
        this.worker.postMessage(req);
      } else {
        const rep = reFilterCachedLogs(
          this.fallbackRawEntries,
          this.fallbackTotalLines,
          this.fallbackFileNames,
          updated,
          5
        );
        this.onAnalysisComplete(rep);
      }
    }
  }

  toggleHealthAndMetrics(): void {
    this.updateNoiseFilter({ healthAndMetrics: !this.noiseConfig().healthAndMetrics });
  }

  toggleSecurityAndAuth(): void {
    this.updateNoiseFilter({ securityAndAuth: !this.noiseConfig().securityAndAuth });
  }

  toggleCorsPreflight(): void {
    this.updateNoiseFilter({ corsPreflight: !this.noiseConfig().corsPreflight });
  }

  addCustomIgnore(pattern: string): void {
    const p = pattern.trim();
    if (!p) return;
    const current = this.noiseConfig().customIgnore;
    if (!current.includes(p)) {
      this.updateNoiseFilter({ customIgnore: [...current, p] });
    }
  }

  removeCustomIgnore(pattern: string): void {
    const current = this.noiseConfig().customIgnore;
    this.updateNoiseFilter({
      customIgnore: current.filter((item) => item !== pattern),
    });
  }

  selectTrace(traceId: string, scrollToLine?: number): void {
    this.selectedTraceId.set(traceId);
    this.crossFileTraceId.set(traceId);
    if (scrollToLine !== undefined) {
      this.targetLogLine.set(scrollToLine);
      setTimeout(() => this.targetLogLine.set(null), 1500);
    }
    this.autoSaveSession();
  }

  navigateToLine(line: number): void {
    this.targetLogLine.set(line);
    setTimeout(() => this.targetLogLine.set(null), 1500);
  }

  selectNextTrace(): void {
    const filtered = this.filteredTraces();
    if (filtered.length === 0) return;
    const currentId = this.selectedTraceId();
    if (!currentId) {
      this.selectTrace(filtered[0].traceId);
      return;
    }
    const idx = filtered.findIndex((t) => t.traceId === currentId);
    if (idx >= 0 && idx < filtered.length - 1) {
      this.selectTrace(filtered[idx + 1].traceId);
    }
  }

  selectPrevTrace(): void {
    const filtered = this.filteredTraces();
    if (filtered.length === 0) return;
    const currentId = this.selectedTraceId();
    if (!currentId) {
      this.selectTrace(filtered[0].traceId);
      return;
    }
    const idx = filtered.findIndex((t) => t.traceId === currentId);
    if (idx > 0) {
      this.selectTrace(filtered[idx - 1].traceId);
    }
  }

  inspectN1Pattern(pattern: N1Pattern): void {
    this.selectTrace(pattern.traceId, pattern.lineNumbers[0]);
    this.activeView.set('explorer');
  }

  // Switch to Cross-File view for a specific trace
  inspectCrossFile(traceId: string): void {
    this.crossFileTraceId.set(traceId);
    this.selectedTraceId.set(traceId);
    this.activeView.set('crossfile');
  }

  setActiveView(view: 'explorer' | 'crossfile' | 'scoped' | 'settings'): void {
    const cur = this.activeView();
    if (cur === 'explorer' || cur === 'crossfile' || cur === 'scoped') {
      this.previousLogView.set(cur);
    }
    this.activeView.set(view);
    this.autoSaveSession();
  }

  openSettingsView(): void {
    this.setActiveView('settings');
  }

  closeSettingsView(): void {
    this.setActiveView(this.previousLogView());
  }

  openIngestionModal(): void {
    this.isIngestionModalOpen.set(true);
  }

  closeIngestionModal(): void {
    this.isIngestionModalOpen.set(false);
  }

  reset(): void {
    this.status.set('idle');
    this.report.set(null);
    this.selectedTraceId.set(null);
    this.crossFileTraceId.set('');
    this.targetLogLine.set(null);
    this.activeSupplierFilter.set(null);
    this.activeContextFilters.set({});
    this.contextFilterLineScope.set('matching_lines');
    this.error.set(null);
    this.clearUploadedFiles();
    this.persistence.clearSession();
    this.openIngestionModal();
  }

  isSupplierContextFilterable(item: BusinessContextItem): boolean {
    return item.key === 'supplierId' || item.key === 'beId';
  }

  isContextItemActive(item: BusinessContextItem): boolean {
    const activeVal = this.getContextFilterValue(item.key);
    return activeVal === item.value;
  }

  getContextFilterValue(key: string): string {
    const fromMap = this.activeContextFilters()[key];
    if (fromMap) return fromMap;
    const sup = this.activeSupplierFilter();
    if (sup && sup.key === key) return sup.value;
    return '';
  }

  getRelatedSupplierTraceIds(key: 'supplierId' | 'beId', value: string): Set<string> {
    const idx = this.businessContextIndex();
    const result = new Set<string>();

    if (key === 'supplierId') {
      idx.bySupplierId.get(value)?.forEach((id) => result.add(id));
      const linkedBes = idx.supplierToBeIds.get(value);
      if (linkedBes) {
        for (const be of linkedBes) {
          if (idx.beIdToSuppliers.get(be)?.size === 1) {
            idx.byBeId.get(be)?.forEach((id) => result.add(id));
          }
        }
      }
    } else {
      idx.byBeId.get(value)?.forEach((id) => result.add(id));
      const linkedSups = idx.beIdToSuppliers.get(value);
      if (linkedSups && linkedSups.size === 1) {
        const soleSup = Array.from(linkedSups)[0];
        idx.bySupplierId.get(soleSup)?.forEach((id) => result.add(id));
      }
    }

    return result;
  }

  getTraceIdsForContext(key: string, value: string): Set<string> {
    if (key === 'supplierId' || key === 'beId') {
      return this.getRelatedSupplierTraceIds(key, value);
    }
    const idx = this.businessContextIndex();
    return new Set<string>(idx.byKeyAndValue.get(key)?.get(value) ?? []);
  }

  getContextMatchCount(item: BusinessContextItem): number {
    return this.getTraceIdsForContext(item.key, item.value).size;
  }

  /**
   * Builds dropdown category groups for the CONTEXT section from all discovered domain identifiers
   * across the report and the currently inspected trace.
   */
  getContextDropdownGroups(trace: Trace | null): ContextDropdownGroup[] {
    const idx = this.businessContextIndex();
    const traceValsMap = trace ? idx.traceValuesByKey.get(trace.traceId) : undefined;
    const fallbackTraceItems = trace && !traceValsMap ? extractBusinessContext(trace.entries) : [];

    const groups: ContextDropdownGroup[] = [];
    for (const def of BUSINESS_CONTEXT_PATTERNS) {
      const globalValMap = idx.byKeyAndValue.get(def.key);
      let currentTraceValues = traceValsMap?.get(def.key) ?? [];
      if (currentTraceValues.length === 0 && fallbackTraceItems.length > 0) {
        currentTraceValues = fallbackTraceItems
          .filter((i) => i.key === def.key)
          .map((i) => i.value);
      }

      const allValsSet = new Set<string>(currentTraceValues);
      if (globalValMap) {
        for (const val of globalValMap.keys()) {
          allValsSet.add(val);
        }
      }

      if (allValsSet.size === 0) continue;

      const inTraceSet = new Set<string>(currentTraceValues);
      const options: ContextDropdownOption[] = Array.from(allValsSet)
        .map((value) => ({
          value,
          traceCount: Math.max(1, this.getTraceIdsForContext(def.key, value).size),
          inCurrentTrace: inTraceSet.has(value),
        }))
        .sort((a, b) => {
          if (a.inCurrentTrace !== b.inCurrentTrace) return a.inCurrentTrace ? -1 : 1;
          if (b.traceCount !== a.traceCount) return b.traceCount - a.traceCount;
          return a.value.localeCompare(b.value);
        });

      groups.push({
        key: def.key,
        label: def.label,
        shortLabel: def.shortLabel,
        icon: def.icon,
        selectedValue: this.getContextFilterValue(def.key),
        currentTraceValues,
        options,
      });
    }

    return groups;
  }

  /**
   * Evaluates whether a single LogEntry matches all active Context dropdown filters (O(1) lookup + 1:1 supplier/beId link).
   */
  doesEntryMatchActiveContext(entry: LogEntry): boolean {
    const active = this.activeContextFilterList();
    if (active.length === 0 || this.contextFilterLineScope() === 'full_trace') {
      return true;
    }

    const idx = this.businessContextIndex();
    const rawMsgLower = (entry.message + (entry.rawLines ? ' ' + entry.rawLines.join(' ') : '')).toLowerCase();

    for (const f of active) {
      let matchedThisFilter = idx.entryIdsByKeyAndValue.get(`${f.key}:${f.value}`)?.has(entry.id) ?? false;

      if (!matchedThisFilter && f.key === 'supplierId') {
        const linkedBes = idx.supplierToBeIds.get(f.value);
        if (linkedBes) {
          for (const be of linkedBes) {
            if (idx.beIdToSuppliers.get(be)?.size === 1 && idx.entryIdsByKeyAndValue.get(`beId:${be}`)?.has(entry.id)) {
              matchedThisFilter = true;
              break;
            }
          }
        }
      } else if (!matchedThisFilter && f.key === 'beId') {
        const linkedSups = idx.beIdToSuppliers.get(f.value);
        if (linkedSups && linkedSups.size === 1) {
          const soleSup = Array.from(linkedSups)[0];
          if (idx.entryIdsByKeyAndValue.get(`supplierId:${soleSup}`)?.has(entry.id)) {
            matchedThisFilter = true;
          }
        }
      }

      if (!matchedThisFilter && rawMsgLower.includes(f.value.toLowerCase())) {
        matchedThisFilter = true;
      }

      if (!matchedThisFilter) {
        return false;
      }
    }

    return true;
  }

  /**
   * Filters a trace's log entries based on active Context dropdown selections, preserving correlated
   * ERROR/FATAL entries in matched traces and gracefully falling back if matched via parent hop.
   */
  filterEntriesByActiveContext(entries: LogEntry[], traceId?: string): LogEntry[] {
    if (!this.hasActiveContextFilters() || this.contextFilterLineScope() === 'full_trace') {
      return entries;
    }
    const allowedTraceIds = this.contextFilteredTraceIds();
    if (traceId && allowedTraceIds && !allowedTraceIds.has(traceId)) {
      return [];
    }

    const directMatches = entries.filter(
      (e) => this.doesEntryMatchActiveContext(e) || e.level === 'ERROR' || e.level === 'FATAL'
    );
    return directMatches.length > 0 ? directMatches : entries;
  }

  toggleContextLineScope(): void {
    this.contextFilterLineScope.update((curr) =>
      curr === 'matching_lines' ? 'full_trace' : 'matching_lines'
    );
  }

  /**
   * Sets or clears a Context dropdown filter in place (works in both Cross-File Correlation and Waterfall Explorer)
   * and auto-focuses a matching trace when the current trace doesn't match.
   */
  setContextDropdownFilter(key: string, value: string): void {
    const cleanVal = (value || '').trim();
    this.activeContextFilters.update((curr) => {
      const next = { ...curr };
      if (cleanVal) {
        next[key] = cleanVal;
      } else {
        delete next[key];
      }
      return next;
    });

    // Sync supplier/beId sidebar banner state
    if (key === 'supplierId' || key === 'beId') {
      if (!cleanVal) {
        if (this.activeSupplierFilter()?.key === key) {
          this.activeSupplierFilter.set(null);
        }
      } else {
        const def = BUSINESS_CONTEXT_PATTERNS.find((p) => p.key === key);
        const idx = this.businessContextIndex();
        let linkedSupplierId: string | undefined;
        let linkedBeId: string | undefined;

        if (key === 'supplierId') {
          const bes = idx.supplierToBeIds.get(cleanVal);
          if (bes && bes.size === 1) {
            const be = Array.from(bes)[0];
            if (idx.beIdToSuppliers.get(be)?.size === 1) linkedBeId = be;
          }
        } else {
          const sups = idx.beIdToSuppliers.get(cleanVal);
          if (sups && sups.size === 1) linkedSupplierId = Array.from(sups)[0];
        }

        this.activeSupplierFilter.set({
          key,
          label: def?.label || key,
          value: cleanVal,
          icon: def?.icon || 'label',
          linkedSupplierId,
          linkedBeId,
        });
      }
    }

    // Auto-select first matching trace if current trace doesn't match the new filter
    const filtered = this.filteredTraces();
    if (filtered.length > 0) {
      const curExplorerId = this.selectedTraceId();
      if (!curExplorerId || !filtered.some((t) => t.traceId === curExplorerId)) {
        this.selectedTraceId.set(filtered[0].traceId);
      }
      const curCrossId = this.crossFileTraceId();
      if (!curCrossId || !filtered.some((t) => t.traceId === curCrossId)) {
        this.crossFileTraceId.set(filtered[0].traceId);
      }
    }
  }

  clearAllContextFilters(): void {
    this.activeContextFilters.set({});
    this.activeSupplierFilter.set(null);
  }

  toggleSupplierContextFilter(item: BusinessContextItem): void {
    if (!this.isSupplierContextFilterable(item)) return;

    const current = this.activeSupplierFilter();
    if (current && current.key === item.key && current.value === item.value) {
      this.activeSupplierFilter.set(null);
      this.activeContextFilters.update((curr) => {
        const next = { ...curr };
        delete next[item.key];
        return next;
      });
      return;
    }

    const idx = this.businessContextIndex();
    let linkedSupplierId: string | undefined;
    let linkedBeId: string | undefined;

    if (item.key === 'supplierId') {
      const bes = idx.supplierToBeIds.get(item.value);
      if (bes && bes.size === 1) {
        const be = Array.from(bes)[0];
        if (idx.beIdToSuppliers.get(be)?.size === 1) {
          linkedBeId = be;
        }
      }
    } else if (item.key === 'beId') {
      const sups = idx.beIdToSuppliers.get(item.value);
      if (sups && sups.size === 1) {
        linkedSupplierId = Array.from(sups)[0];
      }
    }

    this.activeSupplierFilter.set({
      key: item.key as 'supplierId' | 'beId',
      label: item.label,
      value: item.value,
      icon: item.icon,
      linkedSupplierId,
      linkedBeId,
    });
    this.activeContextFilters.set({ [item.key]: item.value });

    // Clear conflicting sidebar filters so all threads for this supplier are visible
    this.n1OnlyFilter.set(false);
    this.selectedFileFilter.set('all');
    this.filterQuery.set('');
    this.setSidebarOpen(true);

    if (this.activeView() !== 'explorer') {
      this.setActiveView('explorer');
    }

    const filtered = this.filteredTraces();
    const selId = this.selectedTraceId();
    if (filtered.length > 0 && (!selId || !filtered.some((t) => t.traceId === selId))) {
      this.selectTrace(filtered[0].traceId);
    }
  }

  clearSupplierContextFilter(): void {
    this.clearAllContextFilters();
  }

  // Search traces by trace_id OR async_id OR threadName (scoped by active file filter if set)
  searchTraces(query: string): Trace[] {
    const rep = this.report();
    const q = query.trim().toLowerCase();
    if (!rep || !q) return [];

    const fileFilter = this.selectedFileFilter();
    const ctxAllowedIds = this.contextFilteredTraceIds();
    let pool = rep.traces;
    if (ctxAllowedIds !== null) {
      pool = pool.filter((t) => ctxAllowedIds.has(t.traceId));
    }
    if (fileFilter !== 'all') {
      pool = pool.filter((t) => t.sourceFiles && t.sourceFiles.includes(fileFilter));
    }

    return pool
      .filter(
        (t) =>
          t.traceId.toLowerCase().includes(q) ||
          t.asyncIds?.some((a) => a.toLowerCase().includes(q)) ||
          t.threadNames?.some((th) => th.toLowerCase().includes(q)) ||
          t.services.some((s) => s.toLowerCase().includes(q)) ||
          t.entries.some((e) => e.message.toLowerCase().includes(q))
      )
      .slice(0, 15);
  }

  selectFileFilter(file: string): void {
    this.selectedFileFilter.set(file);
  }

  resetFileFilter(): void {
    this.selectedFileFilter.set('all');
  }

  toggleFileFilter(file: string): void {
    if (this.selectedFileFilter() === file) {
      this.selectedFileFilter.set('all');
    } else {
      this.selectedFileFilter.set(file);
    }
  }

  // Sidebar state toggle & persistence
  private loadSidebarState(): boolean {
    try {
      const stored = localStorage.getItem('logslicer_sidebar_open');
      if (stored !== null) {
        return JSON.parse(stored);
      }
    } catch {
      // Default to open
    }
    return true;
  }

  toggleSidebar(): void {
    this.setSidebarOpen(!this.isSidebarOpen());
  }

  setSidebarOpen(open: boolean): void {
    this.isSidebarOpen.set(open);
    try {
      localStorage.setItem('logslicer_sidebar_open', JSON.stringify(open));
    } catch {
      // Ignore in non-browser contexts
    }
  }

  private onAnalysisComplete(report: AnalysisReport): void {
    this.activeSupplierFilter.set(null);
    this.activeContextFilters.set({});
    this.contextFilterLineScope.set('matching_lines');
    this.report.set(report);
    this.status.set('ready');
    this.progress.set(100);
    this.progressMessage.set('Ready');
    this.isIngestionModalOpen.set(false);

    // Auto-select primary multi-service trace (or top N+1 / error trace)
    if (report.traces.length > 0) {
      const multiHopTrace = report.traces.find((t) => t.services.length > 1);
      const topN1Trace = report.traces.find((t) => t.hasN1);
      const targetId = multiHopTrace ? multiHopTrace.traceId : (topN1Trace ? topN1Trace.traceId : report.traces[0].traceId);
      this.selectedTraceId.set(targetId);
      this.crossFileTraceId.set(targetId);
    }
    if (this.scopedFilter()) {
      this.activeView.set('scoped');
    }
    this.autoSaveSession();
  }

  private formatBytes(bytes: number): string {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  }
}
