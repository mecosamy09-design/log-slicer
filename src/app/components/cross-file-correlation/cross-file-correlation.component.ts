import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  ViewChild,
  inject,
  signal,
  computed,
  effect,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatChipsModule } from '@angular/material/chips';
import { MatCardModule } from '@angular/material/card';
import { MatTooltipModule } from '@angular/material/tooltip';
import { MatProgressBarModule } from '@angular/material/progress-bar';
import { MatSidenavModule } from '@angular/material/sidenav';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatSelectModule } from '@angular/material/select';
import {
  ContextDropdownGroup,
  LogAnalyzerService,
  SmartTraceSuggestion,
} from '../../services/log-analyzer.service';
import { I18nService } from '../../services/i18n.service';
import {
  BusinessContextItem,
  CleanedStackTrace,
  FileTraceContribution,
  LogEntry,
  Trace,
  UploadedLogFile,
} from '../../models/log-entry.model';
import { AiExplainerService } from '../../services/ai-explainer.service';
import {
  extractTraceDiagnosticSummary,
  HttpRpcCall,
  isSignalEntry,
  parseCleanStackTrace,
  TraceDiagnosticSummary,
} from '../../utils/trace-diagnostics';

@Component({
  selector: 'app-cross-file-correlation',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    MatButtonModule,
    MatIconModule,
    MatChipsModule,
    MatCardModule,
    MatTooltipModule,
    MatProgressBarModule,
    MatSidenavModule,
    MatFormFieldModule,
    MatSelectModule,
  ],
  templateUrl: './cross-file-correlation.component.html',
  styleUrls: ['./cross-file-correlation.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CrossFileCorrelationComponent {
  readonly analyzer = inject(LogAnalyzerService);
  readonly i18n = inject(I18nService);
  readonly ai = inject(AiExplainerService);

  @ViewChild('fileInput') fileInputRef!: ElementRef<HTMLInputElement>;

  readonly inputTraceId = signal<string>('');
  readonly expandedEntryIds = signal<Set<string>>(new Set());
  readonly copiedTraceId = signal<string | null>(null);
  readonly isDragging = signal<boolean>(false);

  // Feature 1: Signal-Only Default Timeline Mode ('signal' default vs 'all' raw logs)
  readonly streamMode = signal<'signal' | 'all'>('signal');

  // File filter for event stream ('all' or specific fileName)
  readonly activeFileStreamTab = signal<string>('all');

  // Severity filter for event stream ('all', 'errors_warnings', 'http_db')
  readonly streamSeverityFilter = signal<'all' | 'errors_warnings' | 'http_db'>('all');

  // Feature 5: Active Selected Hop Filter
  readonly activeHopFilter = signal<number | null>(null);

  // Feature 5: Paginator for Inter-Service HTTP Requests & RPC Sequence (5 by 5, zero y-scroll)
  readonly httpCallsPage = signal<number>(0);
  readonly httpCallsPageSize = signal<number>(5);

  readonly totalHttpCalls = computed<number>(() => {
    return this.diagnosticSummary()?.httpCalls.length ?? 0;
  });

  readonly totalHttpCallPages = computed<number>(() => {
    const total = this.totalHttpCalls();
    return total > 0 ? Math.ceil(total / this.httpCallsPageSize()) : 1;
  });

  readonly pagedHttpCalls = computed<HttpRpcCall[]>(() => {
    const calls = this.diagnosticSummary()?.httpCalls ?? [];
    const page = this.httpCallsPage();
    const size = this.httpCallsPageSize();
    const start = page * size;
    return calls.slice(start, start + size);
  });

  readonly httpCallsStartIndex = computed<number>(() => {
    const total = this.totalHttpCalls();
    if (total === 0) return 0;
    return this.httpCallsPage() * this.httpCallsPageSize() + 1;
  });

  readonly httpCallsEndIndex = computed<number>(() => {
    const total = this.totalHttpCalls();
    return Math.min(total, (this.httpCallsPage() + 1) * this.httpCallsPageSize());
  });

  readonly httpCallPagesList = computed<number[]>(() => {
    const pages = this.totalHttpCallPages();
    return Array.from({ length: pages }, (_, i) => i);
  });

  prevHttpCallsPage(): void {
    if (this.httpCallsPage() > 0) {
      this.httpCallsPage.update((p) => p - 1);
    }
  }

  nextHttpCallsPage(): void {
    if (this.httpCallsPage() < this.totalHttpCallPages() - 1) {
      this.httpCallsPage.update((p) => p + 1);
    }
  }

  setHttpCallsPage(page: number): void {
    const max = this.totalHttpCallPages() - 1;
    this.httpCallsPage.set(Math.max(0, Math.min(page, max)));
  }

  // Feature 6: Selected Entry in Right-Side Drawer
  readonly selectedStreamEntry = signal<LogEntry | null>(null);

  // Stack trace visibility and copy state
  readonly showFullStackTrace = signal<boolean>(false);
  readonly copiedStackTrace = signal<boolean>(false);
  readonly copiedBusinessKey = signal<string | null>(null);
  readonly copiedJson = signal<boolean>(false);
  readonly expandedFrameworkGroups = signal<Set<string>>(new Set());

  // Progressive rendering for 0ms routing & instant rendering on large log files
  readonly streamVisibleCount = signal<number>(100);
  readonly streamFilterQuery = signal<string>('');

  // Diagnostic Root Cause & Thread Details Summary computed
  readonly diagnosticSummary = computed<TraceDiagnosticSummary | null>(() => {
    const corr = this.analyzer.crossFileCorrelation();
    if (!corr || !corr.trace) return null;
    return extractTraceDiagnosticSummary(corr.trace);
  });

  readonly contextDropdownGroups = computed<ContextDropdownGroup[]>(() => {
    const corr = this.analyzer.crossFileCorrelation();
    return this.analyzer.getContextDropdownGroups(corr?.trace ?? null);
  });

  readonly contextMatchedTraces = computed<Trace[]>(() => {
    if (!this.analyzer.hasActiveContextFilters()) return [];
    return this.analyzer.filteredTraces();
  });

  // Feature 4: Cleaned Stack Trace computed for currently selected drawer entry
  readonly cleanedSelectedStackTrace = computed<CleanedStackTrace | null>(() => {
    const entry = this.selectedStreamEntry();
    if (!entry) return null;
    if (entry.cleanedStackTrace) return entry.cleanedStackTrace;
    if (entry.rawLines && entry.rawLines.length > 1) {
      return parseCleanStackTrace(entry.rawLines);
    }
    if (entry.message.includes('Exception') || entry.message.includes('Error:') || entry.message.includes('\tat ')) {
      return parseCleanStackTrace(entry.message.split('\n'));
    }
    return null;
  });

  // Search by trace_id OR async_id OR threadName
  readonly searchMatches = computed(() => {
    const q = this.inputTraceId().trim();
    if (!q || q.length < 2) return [];
    return this.analyzer.searchTraces(q);
  });

  // Multiple traces matching the same async_id / worker thread
  readonly matchingAsyncTraces = computed(() => {
    const q = this.inputTraceId().trim().toLowerCase();
    if (!q) return [];
    const rep = this.analyzer.report();
    if (!rep) return [];
    return rep.traces.filter(
      (t) =>
        t.asyncIds?.some((a) => a.toLowerCase() === q) ||
        t.threadNames?.some((th) => th.toLowerCase() === q)
    );
  });

  // Filtered & sliced stream entries for high-performance 60fps rendering
  readonly visibleInterleavedEntries = computed(() => {
    const corr = this.analyzer.crossFileCorrelation();
    if (!corr) return [];

    let list = corr.interleavedEntries;
    const hasCtxFilter = this.analyzer.hasActiveContextFilters();

    if (hasCtxFilter) {
      list = this.analyzer.filterEntriesByActiveContext(list, corr.traceId);
    }

    // 1. Filter by Hop if clicked in Hop Strip
    const hopStep = this.activeHopFilter();
    if (hopStep !== null) {
      const diag = this.diagnosticSummary();
      const targetCall = diag?.httpCalls.find((h) => h.step === hopStep);
      if (targetCall) {
        list = list.filter(
          (e) =>
            e.lineNumber === targetCall.sourceLine ||
            e.lineNumber === targetCall.targetLine ||
            e.message.includes(targetCall.path) ||
            e.message.includes(targetCall.url)
        );
      }
    }

    // 2. Filter by selected File Stream Tab
    const fileTab = this.activeFileStreamTab();
    if (fileTab !== 'all') {
      list = list.filter((e) => e.sourceFile === fileTab);
    }

    // 3. Feature 1: Signal-Only Filter (Default mode, skipped when Matching Lines context filter is active)
    if (this.streamMode() === 'signal' && !(hasCtxFilter && this.analyzer.contextFilterLineScope() === 'matching_lines')) {
      const total = list.length;
      list = list.filter((e, idx) => isSignalEntry(e, idx === 0, idx === total - 1));
    }

    // 4. Filter by Stream Severity
    const sev = this.streamSeverityFilter();
    if (sev === 'errors_warnings') {
      list = list.filter(
        (e) =>
          e.level === 'ERROR' ||
          e.level === 'FATAL' ||
          e.level === 'WARN' ||
          e.isRootCause ||
          e.isCascadingError ||
          e.message.includes('Exception') ||
          e.message.includes(' 500') ||
          e.message.includes(': 500')
      );
    } else if (sev === 'http_db') {
      list = list.filter(
        (e) =>
          e.isHttp ||
          e.isSql ||
          e.message.includes('HTTP') ||
          e.message.includes('SELECT') ||
          e.message.includes('URL  =>')
      );
    }

    // 5. Filter by text search query
    const filter = this.streamFilterQuery().trim().toLowerCase();
    if (filter) {
      list = list.filter(
        (e) =>
          e.message.toLowerCase().includes(filter) ||
          e.service.toLowerCase().includes(filter) ||
          e.level.toLowerCase().includes(filter) ||
          (e.asyncId && e.asyncId.toLowerCase().includes(filter)) ||
          (e.threadName && e.threadName.toLowerCase().includes(filter)) ||
          (e.sourceFile && e.sourceFile.toLowerCase().includes(filter))
      );
    }

    return list.slice(0, this.streamVisibleCount());
  });

  readonly totalStreamEntriesCount = computed(() => {
    const corr = this.analyzer.crossFileCorrelation();
    if (!corr) return 0;

    let list = corr.interleavedEntries;
    const hasCtxFilter = this.analyzer.hasActiveContextFilters();
    if (hasCtxFilter) {
      list = this.analyzer.filterEntriesByActiveContext(list, corr.traceId);
    }

    const fileTab = this.activeFileStreamTab();
    if (fileTab !== 'all') {
      list = list.filter((e) => e.sourceFile === fileTab);
    }

    if (this.streamMode() === 'signal' && !(hasCtxFilter && this.analyzer.contextFilterLineScope() === 'matching_lines')) {
      const total = list.length;
      list = list.filter((e, idx) => isSignalEntry(e, idx === 0, idx === total - 1));
    }

    const sev = this.streamSeverityFilter();
    if (sev === 'errors_warnings') {
      list = list.filter(
        (e) =>
          e.level === 'ERROR' ||
          e.level === 'FATAL' ||
          e.level === 'WARN' ||
          e.isRootCause ||
          e.isCascadingError ||
          e.message.includes('Exception') ||
          e.message.includes(' 500')
      );
    } else if (sev === 'http_db') {
      list = list.filter(
        (e) =>
          e.isHttp ||
          e.isSql ||
          e.message.includes('HTTP') ||
          e.message.includes('SELECT') ||
          e.message.includes('URL  =>')
      );
    }

    const filter = this.streamFilterQuery().trim().toLowerCase();
    if (!filter) return list.length;

    return list.filter(
      (e) =>
        e.message.toLowerCase().includes(filter) ||
        e.service.toLowerCase().includes(filter) ||
        e.level.toLowerCase().includes(filter) ||
        (e.asyncId && e.asyncId.toLowerCase().includes(filter)) ||
        (e.threadName && e.threadName.toLowerCase().includes(filter))
    ).length;
  });

  loadMoreEntries(): void {
    this.streamVisibleCount.update((c) => c + 100);
  }

  showAllEntries(): void {
    const corr = this.analyzer.crossFileCorrelation();
    if (corr) {
      this.streamVisibleCount.set(corr.interleavedEntries.length);
    }
  }

  constructor() {
    effect(() => {
      const activeId = this.analyzer.crossFileTraceId();
      if (activeId && this.inputTraceId() !== activeId) {
        this.inputTraceId.set(activeId);
      }
    });
  }

  // Feature 1: Toggle Signal-Only vs All Raw Logs Mode
  setStreamMode(mode: 'signal' | 'all'): void {
    this.streamMode.set(mode);
    this.streamSeverityFilter.set('all');
    this.activeHopFilter.set(null);
  }

  // Feature 3: Jump to Root Cause
  jumpToRootCause(): void {
    const diag = this.diagnosticSummary();
    if (!diag) return;

    if (diag.failingLine) {
      this.analyzer.navigateToLine(diag.failingLine);
    }

    const row = this.visibleInterleavedEntries().find(
      (e) => e.isRootCause || (diag.rootCauseEntryId && e.id === diag.rootCauseEntryId) || (diag.failingLine && e.lineNumber === diag.failingLine)
    );

    if (row) {
      this.openDrawerWithEntry(row);
      setTimeout(() => {
        const el = document.getElementById(`entry-${row.id}`);
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          el.classList.add('row-highlight-pulse');
          setTimeout(() => el.classList.remove('row-highlight-pulse'), 2500);
        }
      }, 100);
    }
  }

  // Feature 5: Inter-Service HTTP Hop Filter
  filterByHop(call: HttpRpcCall): void {
    if (this.activeHopFilter() === call.step) {
      this.activeHopFilter.set(null);
    } else {
      this.activeHopFilter.set(call.step);
      if (call.sourceLine) {
        this.analyzer.navigateToLine(call.sourceLine);
      }
    }
  }

  clearHopFilter(): void {
    this.activeHopFilter.set(null);
  }

  onContextDropdownChange(key: string, value: string): void {
    this.analyzer.setContextDropdownFilter(key, value);
  }

  copyContextValue(key: string, value: string, evt?: MouseEvent): void {
    evt?.stopPropagation();
    navigator.clipboard.writeText(value).then(() => {
      this.copiedBusinessKey.set(`${key}:${value}`);
      setTimeout(() => {
        if (this.copiedBusinessKey() === `${key}:${value}`) {
          this.copiedBusinessKey.set(null);
        }
      }, 1800);
    });
  }

  // Feature 2: Filter Sidebar by Supplier / Business Entity or Copy Business Context Pill
  onContextPillClick(item: BusinessContextItem): void {
    if (this.analyzer.isSupplierContextFilterable(item)) {
      this.analyzer.toggleSupplierContextFilter(item);
    } else {
      this.copyBusinessContext(item);
    }
  }

  copyBusinessContext(item: BusinessContextItem, evt?: MouseEvent): void {
    evt?.stopPropagation();
    navigator.clipboard.writeText(item.value).then(() => {
      this.copiedBusinessKey.set(item.key + ':' + item.value);
      setTimeout(() => {
        if (this.copiedBusinessKey() === item.key + ':' + item.value) {
          this.copiedBusinessKey.set(null);
        }
      }, 1800);
    });
  }

  // Feature 6: Drawer Controls
  openDrawerWithEntry(entry: LogEntry): void {
    this.selectedStreamEntry.set(entry);
  }

  closeDrawer(): void {
    this.selectedStreamEntry.set(null);
  }

  extractJsonBody(entry: LogEntry): string | null {
    const text = entry.message;
    const bodyMatch = text.match(/(?:Body\s*=>\s*|is:\s*|\bpayload:\s*)([\{\[].*[\}\]])/is);
    if (bodyMatch) {
      try {
        return JSON.stringify(JSON.parse(bodyMatch[1]), null, 2);
      } catch {
        return bodyMatch[1];
      }
    }
    const trimmed = text.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        return JSON.stringify(JSON.parse(trimmed), null, 2);
      } catch {
        return trimmed;
      }
    }
    return null;
  }

  copyDrawerJson(json: string): void {
    navigator.clipboard.writeText(json).then(() => {
      this.copiedJson.set(true);
      setTimeout(() => this.copiedJson.set(false), 2000);
    });
  }

  copyDrawerStackTrace(stack?: string[]): void {
    if (!stack || stack.length === 0) return;
    navigator.clipboard.writeText(stack.join('\n')).then(() => {
      this.copiedStackTrace.set(true);
      setTimeout(() => this.copiedStackTrace.set(false), 2000);
    });
  }

  toggleFrameworkGroup(id: string): void {
    const set = new Set(this.expandedFrameworkGroups());
    if (set.has(id)) {
      set.delete(id);
    } else {
      set.add(id);
    }
    this.expandedFrameworkGroups.set(set);
  }

  isFrameworkGroupExpanded(id: string): boolean {
    return this.expandedFrameworkGroups().has(id);
  }

  analyzeTrace(): void {
    const query = this.inputTraceId().trim();
    if (!query) return;

    const rep = this.analyzer.report();
    if (rep) {
      let match = rep.traces.find((t) => t.traceId === query);
      if (!match) {
        match = rep.traces.find((t) =>
          t.asyncIds?.some((a) => a === query || a.toLowerCase() === query.toLowerCase())
        );
      }
      if (!match) {
        match = rep.traces.find((t) =>
          t.threadNames?.some((th) => th === query || th.toLowerCase() === query.toLowerCase())
        );
      }
      if (!match) {
        const qLower = query.toLowerCase();
        match = rep.traces.find((t) =>
          t.traceId.toLowerCase().includes(qLower) ||
          t.asyncIds?.some((a) => a.toLowerCase().includes(qLower)) ||
          t.threadNames?.some((th) => th.toLowerCase().includes(qLower))
        );
      }

      if (match) {
        this.selectTraceId(match.traceId);
        return;
      }
    }

    this.selectTraceId(query);
  }

  selectTraceId(traceId: string): void {
    this.inputTraceId.set(traceId);
    this.analyzer.crossFileTraceId.set(traceId);
    this.analyzer.selectedTraceId.set(traceId);
    this.activeFileStreamTab.set('all');
    this.streamSeverityFilter.set('all');
    this.activeHopFilter.set(null);
    this.httpCallsPage.set(0);
    this.closeDrawer();
  }

  selectSuggestion(suggestion: SmartTraceSuggestion): void {
    this.selectTraceId(suggestion.traceId);
  }

  diagnoseCorrelationTrace(trace: Trace): void {
    this.ai.openDiagnosisModal(trace);
  }

  diagnoseActiveEntry(): void {
    const entry = this.selectedStreamEntry();
    const corr = this.analyzer.crossFileCorrelation();
    if (entry && corr?.trace) {
      this.ai.openDiagnosisModal(corr.trace, entry);
    }
  }

  copyTraceId(traceId: string): void {
    navigator.clipboard.writeText(traceId).then(() => {
      this.copiedTraceId.set(traceId);
      setTimeout(() => {
        if (this.copiedTraceId() === traceId) {
          this.copiedTraceId.set(null);
        }
      }, 1800);
    });
  }

  copyPayload(entry: LogEntry): void {
    const payload = this.formatPayload(entry);
    navigator.clipboard.writeText(payload);
  }

  toggleExpandEntry(entryId: string): void {
    const set = new Set(this.expandedEntryIds());
    if (set.has(entryId)) {
      set.delete(entryId);
    } else {
      set.add(entryId);
    }
    this.expandedEntryIds.set(set);
  }

  isEntryExpanded(entryId: string): boolean {
    return this.expandedEntryIds().has(entryId);
  }

  selectFile(fileName: string): void {
    this.analyzer.toggleFileFilter(fileName);
    if (this.analyzer.selectedFileFilter() !== 'all') {
      this.activeFileStreamTab.set(this.analyzer.selectedFileFilter());
    } else {
      this.activeFileStreamTab.set('all');
    }
  }

  setStreamFileTab(file: string): void {
    this.activeFileStreamTab.set(file);
  }

  setStreamSeverity(sev: 'all' | 'errors_warnings' | 'http_db'): void {
    this.streamSeverityFilter.set(sev);
  }

  onDragOver(evt: DragEvent): void {
    evt.preventDefault();
    evt.stopPropagation();
    this.isDragging.set(true);
  }

  onDragLeave(evt: DragEvent): void {
    evt.preventDefault();
    evt.stopPropagation();
    this.isDragging.set(false);
  }

  async onDrop(evt: DragEvent): Promise<void> {
    evt.preventDefault();
    evt.stopPropagation();
    this.isDragging.set(false);

    if (evt.dataTransfer && evt.dataTransfer.files.length > 0) {
      await this.analyzer.addFiles(evt.dataTransfer.files);
      this.analyzer.analyzeLoadedFiles();
    }
  }

  async onFilesSelected(evt: Event): Promise<void> {
    const input = evt.target as HTMLInputElement;
    if (input.files && input.files.length > 0) {
      await this.analyzer.addFiles(input.files);
      this.analyzer.analyzeLoadedFiles();
      input.value = '';
    }
  }

  triggerFileInput(): void {
    if (this.fileInputRef) {
      this.fileInputRef.nativeElement.click();
    }
  }

  removeFile(id: string): void {
    this.analyzer.removeUploadedFile(id);
  }

  loadDemoFiles(): void {
    this.analyzer.loadMultiServiceDemo();
  }

  getTraceHealth(trace: Trace): { label: string; badgeClass: string; icon: string } {
    const diag = this.diagnosticSummary();
    if (diag?.verdict === 'CRITICAL_ERROR') {
      return {
        label: diag.verdictTitle,
        badgeClass: 'badge-severity-error',
        icon: 'error',
      };
    }
    if (diag?.verdict === 'N1_BOTTLENECK') {
      return {
        label: diag.verdictTitle,
        badgeClass: 'badge-severity-warn',
        icon: 'warning',
      };
    }
    if (diag?.verdict === 'LATENCY_BOTTLENECK') {
      return {
        label: diag.verdictTitle,
        badgeClass: 'badge-severity-warn',
        icon: 'timer',
      };
    }
    return {
      label: 'HTTP 200 OK (Clean Hop Flow)',
      badgeClass: 'badge-severity-info',
      icon: 'check_circle',
    };
  }

  getServiceBadgeColor(service: string): string {
    const s = (service || '').toLowerCase();
    if (s.includes('order')) return 'svc-order';
    if (s.includes('be-api')) return 'svc-be-api';
    if (s.includes('product')) return 'svc-product';
    if (s.includes('payment')) return 'svc-payment';
    return 'svc-default';
  }

  formatTimestamp(iso?: string): string {
    if (!iso) return '--:--:--.---';
    try {
      const d = new Date(iso);
      return (
        d.toTimeString().split(' ')[0] +
        '.' +
        String(d.getMilliseconds()).padStart(3, '0')
      );
    } catch {
      return iso;
    }
  }

  formatPayload(entry: LogEntry): string {
    if (entry.rawLines.length > 1) {
      return entry.rawLines.join('\n');
    }
    try {
      return JSON.stringify(JSON.parse(entry.message), null, 2);
    } catch {
      return entry.message;
    }
  }
}
