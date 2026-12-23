import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  HostListener,
  ViewChild,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { CdkVirtualScrollViewport, ScrollingModule } from '@angular/cdk/scrolling';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatTooltipModule } from '@angular/material/tooltip';
import { MatChipsModule } from '@angular/material/chips';
import { MatDividerModule } from '@angular/material/divider';
import { MatTableModule } from '@angular/material/table';
import { MatSortModule } from '@angular/material/sort';
import { MatSidenavModule } from '@angular/material/sidenav';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatSelectModule } from '@angular/material/select';
import { ContextDropdownGroup, LogAnalyzerService } from '../../services/log-analyzer.service';
import { I18nService } from '../../services/i18n.service';
import { AiExplainerService } from '../../services/ai-explainer.service';
import { N1AlertsComponent } from '../n1-alerts/n1-alerts.component';
import {
  BusinessContextItem,
  CleanedStackTrace,
  LogEntry,
  Trace,
  WaterfallStep,
} from '../../models/log-entry.model';
import {
  extractTraceDiagnosticSummary,
  parseCleanStackTrace,
  TraceDiagnosticSummary,
} from '../../utils/trace-diagnostics';
import { sortNewestFirst } from '../../utils/live-stream-order';

export type SeverityFilterType =
  'anomalies_only' | 'all' | 'errors_only' | 'warnings_only' | 'infos_only' | 'latency_only';

const LONG_MESSAGE_CHARS = 140;
const MESSAGE_PREVIEW_CHARS = 160;

export interface LogGridRow {
  stepIndex: number;
  id: string;
  lineNumber: number;
  timestamp?: string;
  formattedTime: string;
  level: string;
  service: string;
  message: string;
  messagePreview: string;
  hasExpandableContent: boolean;
  stackLines: string[];
  deltaMs: number;
  relativePercent: number;
  offsetPercent: number;
  isBlockingStep: boolean;
  isFoldedGroup: boolean;
  isRepetitiveBurst?: boolean;
  burstCount?: number;
  burstTotalLines?: number;
  burstDescription?: string;
  burstEntries?: LogEntry[];
  isRootCause?: boolean;
  isCascadingError?: boolean;
  foldedCount?: number;
  foldedWastedMs?: number;
  foldedSignature?: string;
  foldedEntries?: LogEntry[];
  sourceFile?: string;
  rawEntry: LogEntry;
  step: WaterfallStep;
}

@Component({
  selector: 'app-trace-explorer',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    ScrollingModule,
    MatButtonModule,
    MatIconModule,
    MatTooltipModule,
    MatChipsModule,
    MatDividerModule,
    MatTableModule,
    MatSortModule,
    MatSidenavModule,
    MatFormFieldModule,
    MatSelectModule,
    N1AlertsComponent,
  ],
  templateUrl: './trace-explorer.component.html',
  styleUrls: ['./trace-explorer.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TraceExplorerComponent {
  readonly analyzer = inject(LogAnalyzerService);
  readonly i18n = inject(I18nService);
  readonly ai = inject(AiExplainerService);

  readonly diagnosticSummary = computed<TraceDiagnosticSummary | null>(() => {
    const trace = this.analyzer.selectedTrace();
    if (!trace) return null;
    return extractTraceDiagnosticSummary(trace);
  });

  readonly contextDropdownGroups = computed<ContextDropdownGroup[]>(() => {
    return this.analyzer.getContextDropdownGroups(this.analyzer.selectedTrace());
  });

  readonly filteredRawEntries = computed<LogEntry[]>(() => {
    const trace = this.analyzer.selectedTrace();
    if (!trace) return [];
    const entries = this.analyzer.filterEntriesByActiveContext(trace.entries, trace.traceId);
    if (trace.sourceFiles.includes('live-stream.log')) {
      return sortNewestFirst(entries);
    }
    return entries;
  });

  // Feature 1: Signal-Only Default Timeline Mode ('signal' default vs 'all' raw logs)
  readonly timelineMode = signal<'signal' | 'all'>('signal');

  // Interaction Signals
  readonly activeTab = signal<'waterfall' | 'raw' | 'radar'>('waterfall');
  readonly copiedPayloadId = signal<string | null>(null);
  readonly copiedFix = signal<boolean>(false);
  readonly copiedAll = signal<boolean>(false);
  readonly copiedBusinessKey = signal<string | null>(null);
  readonly copiedStackTrace = signal<boolean>(false);
  readonly copiedJson = signal<boolean>(false);

  readonly expandedEntryIds = signal<Set<string>>(new Set());
  readonly expandedFoldedGroups = signal<Set<number>>(new Set());
  readonly expandedBurstIndices = signal<Set<number>>(new Set());
  readonly expandedFrameworkGroups = signal<Set<string>>(new Set());

  // Severity Filter
  readonly severityFilter = signal<SeverityFilterType>('anomalies_only');

  // Feature 6: Right-Side Material Drawer for Inspecting Log Row
  readonly selectedLogEntry = signal<LogEntry | null>(null);
  readonly selectedGridRow = signal<LogGridRow | null>(null);

  // Dynamic Resizable Sidebar (Default 320px, draggable 220px to 750px)
  readonly sidebarWidth = signal<number>(this.loadSidebarWidth());
  readonly isResizingSidebar = signal<boolean>(false);

  // Material Table Column Definitions
  readonly displayedColumns: string[] = [
    'lineNumber',
    'level',
    'formattedTime',
    'deltaMs',
    'relativePercent',
    'service',
    'message',
    'inspectAction',
  ];

  // Timeline All Logs table pagination
  readonly pageSizeOptions = [10, 25, 50];
  readonly pageSize = signal(10);
  readonly pageIndex = signal(0);
  readonly totalGridPages = computed(() =>
    Math.max(1, Math.ceil(this.gridRowData().length / this.pageSize())),
  );
  readonly pagedGridRowData = computed<LogGridRow[]>(() => {
    const start = this.pageIndex() * this.pageSize();
    return this.gridRowData().slice(start, start + this.pageSize());
  });
  readonly gridRangeStart = computed(() =>
    this.gridRowData().length === 0 ? 0 : this.pageIndex() * this.pageSize() + 1,
  );
  readonly gridRangeEnd = computed(() =>
    Math.min(this.pageIndex() * this.pageSize() + this.pageSize(), this.gridRowData().length),
  );

  /** Progressive disclosure: metric summary cards are visible on entry; can be collapsed via the controls bar */
  readonly showMetricFilters = signal(false);

  // Cached Pretty Payloads to avoid re-formatting on every change detection
  private readonly prettyPayloadCache = new Map<string, string>();

  // Filtered steps based on Context dropdowns, Signal-Only mode, severity filter, and active hop
  readonly filteredWaterfallSteps = computed(() => {
    const trace = this.analyzer.selectedTrace();
    if (!trace) return [];

    let steps = trace.waterfallSteps;
    const hasCtxFilter = this.analyzer.hasActiveContextFilters();

    if (hasCtxFilter) {
      const allowedTraceIds = this.analyzer.contextFilteredTraceIds();
      if (allowedTraceIds && !allowedTraceIds.has(trace.traceId)) {
        return [];
      }

      if (this.analyzer.contextFilterLineScope() === 'matching_lines') {
        const ctxMatched = steps.filter(
          (s) =>
            this.analyzer.doesEntryMatchActiveContext(s.entry) ||
            (s.burstEntries?.some((be) => this.analyzer.doesEntryMatchActiveContext(be)) ??
              false) ||
            (s.foldedEntries?.some((fe) => this.analyzer.doesEntryMatchActiveContext(fe)) ??
              false) ||
            s.entry.level === 'ERROR' ||
            s.entry.level === 'FATAL' ||
            s.isRootCause,
        );
        if (ctxMatched.length > 0) {
          steps = ctxMatched;
        }
      }
    }

    const filter = this.severityFilter();

    // 1. Check card-specific filters first
    if (filter === 'errors_only') {
      return steps.filter(
        (s) => !s.isFoldedGroup && (s.entry.level === 'ERROR' || s.entry.level === 'FATAL'),
      );
    }
    if (filter === 'warnings_only') {
      return steps.filter(
        (s) => s.isFoldedGroup || s.isRepetitiveBurst || s.entry.level === 'WARN',
      );
    }
    if (filter === 'infos_only') {
      return steps.filter(
        (s) =>
          !s.isFoldedGroup &&
          !s.isRepetitiveBurst &&
          (s.entry.level === 'INFO' || s.entry.level === 'DEBUG' || s.entry.level === 'TRACE'),
      );
    }
    if (filter === 'latency_only') {
      return steps.filter((s) => s.isBlockingStep || s.deltaMs > 20);
    }

    // When filtering by specific Context lines, keep all matching lines visible even in Signal-Only mode
    if (hasCtxFilter && this.analyzer.contextFilterLineScope() === 'matching_lines') {
      return steps;
    }

    // 2. Feature 1: Signal-Only Default Timeline Mode
    // Shows only: entry & exit lines, HTTP/MQ calls, WARN/ERROR, root cause/cascading, and collapsed loop bursts
    if (this.timelineMode() === 'signal') {
      const total = steps.length;
      return steps.filter((s, idx) => {
        if (idx === 0 || idx === total - 1) return true;
        if (s.isFoldedGroup || s.isRepetitiveBurst) return true;
        if (s.isRootCause || s.isCascadingError) return true;
        if (s.isSignalEntry) return true;
        if (s.entry.level === 'ERROR' || s.entry.level === 'FATAL' || s.entry.level === 'WARN')
          return true;
        if (s.entry.isHttp || s.entry.isSql) return true;
        return false;
      });
    }

    return steps;
  });

  // Table Row Data Signal
  readonly gridRowData = computed<LogGridRow[]>(() => {
    const steps = this.filteredWaterfallSteps();
    return steps.map((step) => {
      let levelLabel: string = step.entry.level;
      if (step.isRepetitiveBurst) {
        levelLabel = 'BURST';
      } else if (step.isFoldedGroup) {
        levelLabel = 'N+1 LOOP';
      } else if (step.isRootCause) {
        levelLabel = 'ROOT CAUSE';
      } else if (step.isCascadingError) {
        levelLabel = 'CASCADING';
      }

      let messageText = step.entry.message;
      if (step.isRepetitiveBurst && step.burstDescription) {
        messageText = step.burstDescription;
      } else if (step.isFoldedGroup) {
        messageText = step.foldedSignature || step.entry.message;
      }

      const rawLines = step.entry.rawLines ?? [];
      const stackLines =
        rawLines.length > 1 ? rawLines.slice(1).filter((line) => line.trim().length > 0) : [];
      const isErrorRow =
        step.entry.level === 'ERROR' ||
        step.entry.level === 'FATAL' ||
        !!step.isRootCause ||
        !!step.isCascadingError;
      const isLongMessage =
        messageText.length > LONG_MESSAGE_CHARS || messageText.split('\n').length > 2;
      const compactText = messageText.replace(/\s+/g, ' ').trim();
      const hasExpandableContent =
        !step.isRepetitiveBurst &&
        !step.isFoldedGroup &&
        (isErrorRow || stackLines.length > 0 || isLongMessage);

      return {
        stepIndex: step.index,
        id: step.entry.id,
        lineNumber: step.entry.lineNumber,
        timestamp: step.entry.timestamp,
        formattedTime: this.formatTimestamp(step.entry.timestamp),
        level: levelLabel,
        service: step.entry.service,
        message: messageText,
        messagePreview:
          compactText.length > MESSAGE_PREVIEW_CHARS
            ? `${compactText.slice(0, MESSAGE_PREVIEW_CHARS - 3).trimEnd()}…`
            : compactText,
        hasExpandableContent,
        stackLines,
        deltaMs: step.deltaMs,
        relativePercent: step.relativePercent,
        offsetPercent: step.offsetPercent,
        isBlockingStep: step.isBlockingStep,
        isFoldedGroup: !!step.isFoldedGroup,
        isRepetitiveBurst: step.isRepetitiveBurst,
        burstCount: step.burstCount,
        burstTotalLines: step.burstTotalLines,
        burstDescription: step.burstDescription,
        burstEntries: step.burstEntries,
        isRootCause: step.isRootCause,
        isCascadingError: step.isCascadingError,
        foldedCount: step.foldedCount,
        foldedWastedMs: step.foldedWastedMs,
        foldedSignature: step.foldedSignature,
        foldedEntries: step.foldedEntries,
        sourceFile: step.entry.sourceFile,
        rawEntry: step.entry,
        step,
      };
    });
  });

  // Feature 4: Cleaned Stack Trace computed for currently selected drawer entry
  readonly cleanedSelectedStackTrace = computed<CleanedStackTrace | null>(() => {
    const entry = this.selectedLogEntry();
    if (!entry) return null;
    if (entry.cleanedStackTrace) return entry.cleanedStackTrace;
    if (entry.rawLines && entry.rawLines.length > 1) {
      return parseCleanStackTrace(entry.rawLines);
    }
    if (
      entry.message.includes('Exception') ||
      entry.message.includes('Error:') ||
      entry.message.includes('\tat ')
    ) {
      return parseCleanStackTrace(entry.message.split('\n'));
    }
    return null;
  });

  @ViewChild('waterfallContainer') waterfallContainer?: ElementRef<HTMLDivElement>;
  @ViewChild('searchInput') searchInput?: ElementRef<HTMLInputElement>;
  @ViewChild('traceScrollViewport') traceScrollViewport?: CdkVirtualScrollViewport;
  @ViewChild('waterfallScrollViewport') waterfallScrollViewport?: CdkVirtualScrollViewport;

  constructor() {
    // The list is measured as empty while this view is hidden, so measure again when it is shown
    effect(() => {
      if (this.analyzer.activeView() === 'explorer') {
        setTimeout(() => this.traceScrollViewport?.checkViewportSize(), 50);
      }
    });
    effect(() => {
      const line = this.analyzer.targetLogLine();
      if (line !== null) {
        setTimeout(() => {
          const el = document.getElementById(`log-line-${line}`);
          if (el) {
            el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            el.classList.add('line-highlight-target');
            setTimeout(() => {
              el.classList.remove('line-highlight-target');
            }, 2500);
          }
        }, 150);
      }
    });

    // Auto-sync AI explanation when selected trace changes and drawer is open
    effect(() => {
      const trace = this.analyzer.selectedTrace();
      if (trace && this.ai.isDrawerOpen() && this.ai.activeTraceId() !== trace.traceId) {
        this.ai.explainTrace(trace);
      }
    });

    // Auto-check viewport size on sidebar collapse/expand animation
    effect(() => {
      const _isOpen = this.analyzer.isSidebarOpen();
      setTimeout(() => {
        this.traceScrollViewport?.checkViewportSize();
        this.waterfallScrollViewport?.checkViewportSize();
      }, 280);
    });

    // Reset All Logs pagination + collapsed rows whenever filters, search, or stream batches change
    effect(() => {
      this.gridRowData();
      this.analyzer.filterQuery();
      this.analyzer.selectedFileFilter();
      this.analyzer.streamBatchId();
      this.activeTab();
      this.pageIndex.set(0);
      this.expandedEntryIds.set(new Set());
    });
  }

  toggleMetricFilters(): void {
    this.showMetricFilters.update((v) => !v);
  }

  // Timeline table pagination
  onPageSizeChange(event: Event): void {
    const value = Number((event.target as HTMLSelectElement).value);
    if (this.pageSizeOptions.includes(value)) {
      this.pageSize.set(value);
      this.pageIndex.set(0);
    }
  }

  goToGridPage(index: number): void {
    this.pageIndex.set(Math.min(Math.max(index, 0), this.totalGridPages() - 1));
  }

  prevGridPage(): void {
    this.pageIndex.update((index) => Math.max(0, index - 1));
  }

  nextGridPage(): void {
    this.pageIndex.update((index) => Math.min(this.totalGridPages() - 1, index + 1));
  }

  /** Windowed page pills: [1, …, 4, 5, 6, …, 12] */
  gridPageNumbers(): (number | 'ellipsis')[] {
    const total = this.totalGridPages();
    const current = this.pageIndex();
    if (total <= 7) {
      return Array.from({ length: total }, (_, index) => index);
    }
    const pages: (number | 'ellipsis')[] = [0];
    const lo = Math.max(1, current - 1);
    const hi = Math.min(total - 2, current + 1);
    if (lo > 1) pages.push('ellipsis');
    for (let index = lo; index <= hi; index++) pages.push(index);
    if (hi < total - 2) pages.push('ellipsis');
    pages.push(total - 1);
    return pages;
  }

  // Per-row expand/collapse for long messages & stack traces
  isRowExpanded(row: LogGridRow): boolean {
    return this.expandedEntryIds().has(row.id);
  }

  toggleRowExpanded(row: LogGridRow, event?: Event): void {
    event?.stopPropagation();
    const next = new Set(this.expandedEntryIds());
    if (next.has(row.id)) {
      next.delete(row.id);
    } else {
      next.add(row.id);
    }
    this.expandedEntryIds.set(next);
  }

  // Keyboard Shortcuts: '↑' / '↓' to glide, 'D' to diagnose, '/' to search, 'Esc' to close/collapse
  @HostListener('window:keydown', ['$event'])
  handleKeyDown(event: KeyboardEvent): void {
    const isInput = ['INPUT', 'TEXTAREA'].includes((event.target as HTMLElement)?.tagName);

    if (!isInput && event.key === '[') {
      event.preventDefault();
      this.analyzer.toggleSidebar();
    } else if ((event.ctrlKey || event.metaKey) && (event.key === 'b' || event.key === 'B')) {
      event.preventDefault();
      this.analyzer.toggleSidebar();
    } else if (event.key === '/' && !isInput) {
      event.preventDefault();
      this.searchInput?.nativeElement.focus();
    } else if (event.key === 'Escape') {
      if (this.selectedLogEntry()) {
        this.closeInspectorDrawer();
      } else if (this.ai.isModalOpen()) {
        this.ai.closeDiagnosisModal();
      } else if (this.ai.isDrawerOpen()) {
        this.ai.closeDrawer();
      } else if (this.analyzer.filterQuery()) {
        this.analyzer.filterQuery.set('');
      } else if (this.analyzer.hasActiveContextFilters()) {
        this.analyzer.clearAllContextFilters();
      } else if (this.expandedEntryIds().size > 0) {
        this.expandedEntryIds.set(new Set());
      }
    } else if (
      (event.key === 'd' || event.key === 'D') &&
      !isInput &&
      !event.metaKey &&
      !event.ctrlKey
    ) {
      event.preventDefault();
      const current = this.analyzer.selectedTrace();
      if (current) {
        this.openTraceDiagnosis(current);
      }
    }
  }

  // Feature 1: Toggle Signal-Only vs All Raw Logs Mode
  setTimelineMode(mode: 'signal' | 'all'): void {
    this.timelineMode.set(mode);
    this.severityFilter.set('all');
  }

  toggleTimelineMode(): void {
    this.timelineMode.update((curr) => (curr === 'signal' ? 'all' : 'signal'));
    this.severityFilter.set('all');
  }

  // Feature 3: Jump to Root Cause button action
  jumpToRootCause(): void {
    const diag = this.diagnosticSummary();
    if (!diag) return;

    if (diag.failingLine) {
      this.analyzer.navigateToLine(diag.failingLine);
    }

    // Locate the root cause row and inspect it in the right drawer
    const row = this.gridRowData().find(
      (r) =>
        r.isRootCause ||
        (diag.rootCauseEntryId && r.id === diag.rootCauseEntryId) ||
        (diag.failingLine && r.lineNumber === diag.failingLine),
    );

    if (row) {
      this.inspectRowEntry(row);
      setTimeout(() => {
        const el = document.getElementById(`row-line-${row.lineNumber}`);
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          el.classList.add('row-highlight-pulse');
          setTimeout(() => el.classList.remove('row-highlight-pulse'), 2500);
        }
      }, 100);
    }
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

  // Feature 2: Auto-Extracted Business Context Pill Filter / Copy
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

  // Feature 1: Loop Repetitive Burst Expand/Collapse
  toggleRepetitiveBurst(stepIndex: number): void {
    const set = new Set(this.expandedBurstIndices());
    if (set.has(stepIndex)) {
      set.delete(stepIndex);
    } else {
      set.add(stepIndex);
    }
    this.expandedBurstIndices.set(set);
  }

  isBurstExpanded(stepIndex: number): boolean {
    return this.expandedBurstIndices().has(stepIndex);
  }

  // Feature 4: Toggle Framework Stack Trace Groups
  toggleFrameworkGroup(groupId: string): void {
    const set = new Set(this.expandedFrameworkGroups());
    if (set.has(groupId)) {
      set.delete(groupId);
    } else {
      set.add(groupId);
    }
    this.expandedFrameworkGroups.set(set);
  }

  isFrameworkGroupExpanded(groupId: string): boolean {
    return this.expandedFrameworkGroups().has(groupId);
  }

  // Feature 6: Right-Side Inspector Drawer Actions
  onRowClick(row: LogGridRow): void {
    if (row.isRepetitiveBurst) {
      this.toggleRepetitiveBurst(row.stepIndex);
      return;
    }
    if (row.isFoldedGroup) {
      this.toggleFoldedGroup(row.stepIndex);
      return;
    }
    this.selectedGridRow.set(row);
    this.selectedLogEntry.set(row.rawEntry);
  }

  inspectRowEntry(row: LogGridRow, evt?: MouseEvent): void {
    evt?.stopPropagation();
    this.selectedGridRow.set(row);
    this.selectedLogEntry.set(row.rawEntry);
  }

  closeInspectorDrawer(): void {
    this.selectedLogEntry.set(null);
    this.selectedGridRow.set(null);
  }

  // Extract JSON payload from log message or rawLines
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
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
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

  diagnoseActiveEntry(): void {
    const entry = this.selectedLogEntry();
    const trace = this.analyzer.selectedTrace();
    if (entry && trace) {
      this.ai.openDiagnosisModal(trace, entry);
    }
  }

  diagnoseRowEntry(row: LogGridRow, evt: MouseEvent): void {
    evt.stopPropagation();
    const trace = this.analyzer.selectedTrace();
    if (trace) {
      this.ai.openDiagnosisModal(trace, row.rawEntry);
    }
  }

  openTraceDiagnosis(trace: Trace, evt?: MouseEvent): void {
    evt?.stopPropagation();
    this.ai.openDiagnosisModal(trace);
  }

  trackByTraceId(_index: number, trace: Trace): string {
    return trace.traceId;
  }

  trackByRowId(_index: number, row: LogGridRow): string {
    return row.id;
  }

  trackByEntryId(_index: number, entry: LogEntry): string {
    return entry.id;
  }

  getSeverityFilterLabel(): string {
    switch (this.severityFilter()) {
      case 'errors_only':
        return 'Errors Only';
      case 'warnings_only':
        return 'Warnings & N+1';
      case 'infos_only':
        return 'Info & Debug';
      case 'latency_only':
        return 'Slow Steps (>20ms)';
      default:
        return 'Filtered';
    }
  }

  private loadSidebarWidth(): number {
    try {
      const saved = localStorage.getItem('logslicer_sidebar_width');
      if (saved) {
        const val = parseInt(saved, 10);
        if (!isNaN(val) && val >= 220 && val <= 750) {
          return val;
        }
      }
    } catch {}
    return 300;
  }

  onResizeStart(event: MouseEvent): void {
    event.preventDefault();
    this.isResizingSidebar.set(true);

    const startX = event.clientX;
    const startWidth = this.sidebarWidth();

    const onMouseMove = (moveEvent: MouseEvent) => {
      const deltaX = moveEvent.clientX - startX;
      const newWidth = Math.min(750, Math.max(220, startWidth + deltaX));
      this.sidebarWidth.set(newWidth);
    };

    const onMouseUp = () => {
      this.isResizingSidebar.set(false);
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      try {
        localStorage.setItem('logslicer_sidebar_width', String(this.sidebarWidth()));
      } catch {}
      this.traceScrollViewport?.checkViewportSize();
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  }

  toggleExpandedSidebar(): void {
    if (this.sidebarWidth() > 450) {
      this.sidebarWidth.set(300);
    } else {
      this.sidebarWidth.set(560);
    }
    try {
      localStorage.setItem('logslicer_sidebar_width', String(this.sidebarWidth()));
    } catch {}
    setTimeout(() => this.traceScrollViewport?.checkViewportSize(), 50);
  }

  formatSidebarTime(trace: Trace): string | null {
    const raw = trace.startTime || trace.entries[0]?.timestamp;
    if (!raw) return null;
    try {
      const d = new Date(raw);
      if (isNaN(d.getTime())) return null;
      return d.toTimeString().split(' ')[0] + '.' + String(d.getMilliseconds()).padStart(3, '0');
    } catch {
      return null;
    }
  }

  getTraceStatusDot(trace: Trace): { color: string; title: string } {
    if (trace.entries.some((e) => e.level === 'ERROR' || e.level === 'FATAL')) {
      return { color: 'dot-red', title: 'Critical Error' };
    }
    if (trace.hasN1) {
      return { color: 'dot-amber', title: 'N+1 Loop' };
    }
    if (trace.durationMs > 100) {
      return { color: 'dot-amber', title: 'Latency Bottleneck' };
    }
    return { color: 'dot-green', title: 'Healthy' };
  }

  countAnomalies(trace: Trace): number {
    const errs = trace.entries.filter((e) => e.level === 'ERROR' || e.level === 'FATAL').length;
    const warns = trace.entries.filter((e) => e.level === 'WARN').length;
    return errs + warns + (trace.n1Patterns?.length || 0);
  }

  getErrorCount(trace: Trace): number {
    return trace.entries.filter((e) => e.level === 'ERROR' || e.level === 'FATAL').length;
  }

  getWarningCount(trace: Trace): number {
    const warnEntries = trace.entries.filter((e) => e.level === 'WARN').length;
    return warnEntries + (trace.n1Patterns?.length || 0);
  }

  getInfoCount(trace: Trace): number {
    return trace.entries.filter(
      (e) => e.level === 'INFO' || e.level === 'DEBUG' || e.level === 'TRACE',
    ).length;
  }

  onCardFilterClick(type: 'latency' | 'errors' | 'warnings' | 'infos'): void {
    const current = this.severityFilter();
    const target: SeverityFilterType =
      type === 'latency'
        ? 'latency_only'
        : type === 'errors'
          ? 'errors_only'
          : type === 'warnings'
            ? 'warnings_only'
            : 'infos_only';

    if (current === target) {
      this.severityFilter.set('all');
    } else {
      this.severityFilter.set(target);
    }
  }

  resetSeverityFilter(): void {
    this.severityFilter.set('all');
    this.timelineMode.set('all');
  }

  copyPayload(entry: LogEntry, evt?: MouseEvent): void {
    evt?.stopPropagation();
    const payload = this.formatPrettyPayload(entry);
    navigator.clipboard.writeText(payload).then(() => {
      this.copiedPayloadId.set(entry.id);
      setTimeout(() => {
        if (this.copiedPayloadId() === entry.id) {
          this.copiedPayloadId.set(null);
        }
      }, 1500);
    });
  }

  toggleFoldedGroup(stepIndex: number): void {
    const set = new Set(this.expandedFoldedGroups());
    if (set.has(stepIndex)) {
      set.delete(stepIndex);
    } else {
      set.add(stepIndex);
    }
    this.expandedFoldedGroups.set(set);
  }

  isGroupFoldedExpanded(stepIndex: number): boolean {
    return this.expandedFoldedGroups().has(stepIndex);
  }

  getDurationBadgeClass(durationMs: number): string {
    if (durationMs < 20) {
      return 'badge-severity-info';
    }
    if (durationMs <= 100) {
      return 'badge-severity-warn';
    }
    return 'badge-severity-error';
  }

  formatTimestamp(iso?: string): string {
    if (!iso) return '--:--:--.---';
    try {
      const d = new Date(iso);
      return d.toTimeString().split(' ')[0] + '.' + String(d.getMilliseconds()).padStart(3, '0');
    } catch {
      return iso;
    }
  }

  formatPrettyPayload(entry: LogEntry): string {
    const cached = this.prettyPayloadCache.get(entry.id);
    if (cached) return cached;

    let result = '';
    if (entry.rawLines.length > 1) {
      result = entry.rawLines.join('\n');
    } else {
      try {
        const parsed = JSON.parse(entry.message);
        result = JSON.stringify(parsed, null, 2);
      } catch {
        result = entry.message;
      }
    }
    this.prettyPayloadCache.set(entry.id, result);
    return result;
  }

  renderAiMarkdown(text: string, isStreaming: boolean): string {
    if (!text && isStreaming) {
      return '<div class="ai-stream-wait"><span class="stream-dot"></span> Analyzing trace context with qwen2.5-coder:1.5b...</div>';
    }
    if (!text) {
      return '';
    }

    let html = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    html = html.replace(/```([a-zA-Z0-9_\-#+]*)\s*([\s\S]*?)```/g, (_m, lang, code) => {
      const displayLang = lang || 'code';
      return `<div class="ai-code-block shadow-xs">
          <div class="ai-code-header">
            <span class="ai-code-lang">${displayLang}</span>
          </div>
          <pre dir="ltr" class="ai-code-pre"><code>${code.trim()}</code></pre>
        </div>`;
    });

    html = html.replace(
      /###\s*([123]\.[^\n\r]+)/g,
      `<h4 class="ai-heading-step">
        <span class="step-dot"></span>
        <span>$1</span>
      </h4>`,
    );

    html = html.replace(/###\s*([^\n\r]+)/g, `<h5 class="ai-heading-sub">$1</h5>`);

    html = html.replace(/`([^`]+)`/g, `<code dir="ltr" class="ai-inline-code">$1</code>`);

    html = html.replace(/\*\*([^*]+)\*\*/g, `<strong class="ai-bold-text">$1</strong>`);

    html = html.replace(
      /^[ \t]*[-*][ \t]+(.*)$/gm,
      `<div class="ai-list-item">
        <span class="list-bullet">•</span>
        <span>$1</span>
      </div>`,
    );

    html = html.replace(
      /^[ \t]*(\d+)\.[ \t]+(.*)$/gm,
      `<div class="ai-list-item">
        <span class="list-number">$1.</span>
        <span>$2</span>
      </div>`,
    );

    if (isStreaming) {
      html += `<span class="ai-cursor-pulse">▍</span>`;
    }

    return html;
  }
}
