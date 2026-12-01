import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatSidenavModule } from '@angular/material/sidenav';
import { MatTooltipModule } from '@angular/material/tooltip';
import { LogAnalyzerService } from '../../services/log-analyzer.service';
import { AiExplainerService } from '../../services/ai-explainer.service';
import { I18nService } from '../../services/i18n.service';
import { CleanedStackTrace, IssueGroup, IssueLineReference } from '../../models/log-entry.model';
import { parseCleanStackTrace } from '../../utils/trace-diagnostics';

export type IssueSortMode = 'occurrences' | 'recent' | 'traces';
export type IssueScopeFilter = 'all' | 'root_cause' | 'recurring';

/** Errors table default page size + selectable options */
const DEFAULT_PAGE_SIZE = 10;
const PAGE_SIZE_OPTIONS = [10, 25, 50];
/** Messages longer than this collapse to two clamped lines by default */
const LONG_MESSAGE_CHARS = 140;

@Component({
  selector: 'app-issue-groups',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    MatButtonModule,
    MatIconModule,
    MatSidenavModule,
    MatTooltipModule,
  ],
  templateUrl: './issue-groups.component.html',
  styleUrls: ['./issue-groups.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class IssueGroupsComponent {
  readonly analyzer = inject(LogAnalyzerService);
  readonly ai = inject(AiExplainerService);
  readonly i18n = inject(I18nService);

  readonly searchQuery = signal<string>('');
  readonly selectedService = signal<string>('all');
  readonly scopeFilter = signal<IssueScopeFilter>('all');
  readonly sortMode = signal<IssueSortMode>('occurrences');
  readonly selectedIssue = signal<IssueGroup | null>(null);
  readonly copiedFingerprintId = signal<string | null>(null);
  readonly expandedFrameworkGroups = signal<Set<string>>(new Set());

  // 10-row default pagination state
  readonly pageSizeOptions = PAGE_SIZE_OPTIONS;
  readonly pageSize = signal(DEFAULT_PAGE_SIZE);
  readonly page = signal(0);
  readonly totalPages = computed(() =>
    Math.max(1, Math.ceil(this.filteredIssues().length / this.pageSize())),
  );

  readonly pagedIssues = computed<IssueGroup[]>(() => {
    const start = this.page() * this.pageSize();
    return this.filteredIssues().slice(start, start + this.pageSize());
  });

  readonly pageRangeStart = computed(() =>
    this.filteredIssues().length === 0 ? 0 : this.page() * this.pageSize() + 1,
  );
  readonly pageRangeEnd = computed(() =>
    Math.min(this.page() * this.pageSize() + this.pageSize(), this.filteredIssues().length),
  );

  // Collapsible long content / stack rows (collapsed by default)
  readonly expandedIssueIds = signal<Set<string>>(new Set());

  constructor() {
    // Reset pagination & collapsed rows whenever the result set changes (search / filters / sort / new report)
    effect(() => {
      this.filteredIssues();
      this.page.set(0);
      this.expandedIssueIds.set(new Set());
    });
  }

  readonly allIssues = computed<IssueGroup[]>(() => this.analyzer.issueGroups());

  readonly totalOccurrences = computed<number>(() =>
    this.allIssues().reduce((sum, g) => sum + g.occurrences, 0),
  );

  readonly affectedTracesCount = computed<number>(() => {
    const set = new Set<string>();
    for (const g of this.allIssues()) {
      for (const tid of g.traceIds) {
        set.add(tid);
      }
    }
    return set.size;
  });

  readonly affectedServices = computed<string[]>(() => {
    const set = new Set<string>();
    for (const g of this.allIssues()) {
      for (const svc of g.services) {
        set.add(svc);
      }
    }
    return Array.from(set).sort();
  });

  readonly filteredIssues = computed<IssueGroup[]>(() => {
    let list = [...this.allIssues()];
    const q = this.searchQuery().trim().toLowerCase();
    const svc = this.selectedService();
    const scope = this.scopeFilter();
    const sort = this.sortMode();

    if (svc !== 'all') {
      list = list.filter((g) => g.services.includes(svc));
    }

    if (scope === 'root_cause') {
      list = list.filter((g) => !g.isCascading);
    } else if (scope === 'recurring') {
      list = list.filter((g) => g.occurrences > 1);
    }

    if (q) {
      list = list.filter(
        (g) =>
          g.exceptionType.toLowerCase().includes(q) ||
          g.normalizedMessage.toLowerCase().includes(q) ||
          g.sampleMessage.toLowerCase().includes(q) ||
          (g.topFrame && g.topFrame.toLowerCase().includes(q)) ||
          (g.logger && g.logger.toLowerCase().includes(q)) ||
          (g.errorId && g.errorId.toLowerCase().includes(q)) ||
          g.services.some((s) => s.toLowerCase().includes(q)) ||
          g.traceIds.some((t) => t.toLowerCase().includes(q)) ||
          g.threadNames.some((th) => th.toLowerCase().includes(q)),
      );
    }

    if (sort === 'occurrences') {
      list.sort(
        (a, b) => b.occurrences - a.occurrences || (b.lastSeenMs ?? 0) - (a.lastSeenMs ?? 0),
      );
    } else if (sort === 'recent') {
      list.sort(
        (a, b) => (b.lastSeenMs ?? 0) - (a.lastSeenMs ?? 0) || b.occurrences - a.occurrences,
      );
    } else if (sort === 'traces') {
      list.sort((a, b) => b.traceIds.length - a.traceIds.length || b.occurrences - a.occurrences);
    }

    return list;
  });

  readonly selectedCleanedStack = computed<CleanedStackTrace | null>(() => {
    const issue = this.selectedIssue();
    if (!issue) return null;
    const entry = issue.representativeEntry;
    if (entry.cleanedStackTrace) return entry.cleanedStackTrace;
    if (entry.rawLines && entry.rawLines.length > 1) {
      return parseCleanStackTrace(entry.rawLines);
    }
    return null;
  });

  /**
   * Clicking a grouped issue filters or jumps to its matching traceId / threadId entries in the virtual-scrolled timeline.
   */
  onIssueRowClick(issue: IssueGroup): void {
    this.analyzer.filterByIssueGroup(issue);
  }

  /**
   * Opens the side inspector drawer for viewing all occurrences, fingerprint details, and representative stack frames.
   */
  inspectIssueDetails(issue: IssueGroup, evt?: Event): void {
    evt?.stopPropagation();
    this.selectedIssue.set(issue);
  }

  closeInspector(): void {
    this.selectedIssue.set(null);
  }

  /**
   * Filters or jumps to a specific trace/thread occurrence in the virtual-scrolled timeline.
   */
  jumpToTimeline(issue: IssueGroup, ref?: IssueLineReference, evt?: Event): void {
    evt?.stopPropagation();
    this.analyzer.filterByIssueGroup(issue, ref, true);
  }

  /**
   * Passes the grouped error summary, occurrence count, and representative stack trace/context
   * (sanitized through LogSanitizerService) into the AI diagnosis modal.
   */
  diagnoseWithAi(issue: IssueGroup, evt?: Event): void {
    evt?.stopPropagation();
    const trace = this.analyzer.traceMap().get(issue.representativeTraceId) ?? null;
    this.ai.diagnoseIssueGroup(issue, trace);
  }

  copyFingerprint(issue: IssueGroup, evt?: Event): void {
    evt?.stopPropagation();
    void navigator.clipboard?.writeText(issue.fingerprint).then(() => {
      this.copiedFingerprintId.set(issue.id);
      setTimeout(() => {
        if (this.copiedFingerprintId() === issue.id) {
          this.copiedFingerprintId.set(null);
        }
      }, 1800);
    });
  }

  toggleFrameworkGroup(key: string): void {
    const next = new Set(this.expandedFrameworkGroups());
    if (next.has(key)) next.delete(key);
    else next.add(key);
    this.expandedFrameworkGroups.set(next);
  }

  isFrameworkExpanded(key: string): boolean {
    return this.expandedFrameworkGroups().has(key);
  }

  // ---- Collapsible long content / stack traces ----

  stackLineCount(issue: IssueGroup): number {
    const raw = issue.representativeEntry.rawLines ?? [];
    return raw.length > 1 ? raw.length - 1 : 0;
  }

  hasExpandableDetails(issue: IssueGroup): boolean {
    return (
      this.stackLineCount(issue) > 0 ||
      issue.representativeEntry.message.length > LONG_MESSAGE_CHARS ||
      (issue.normalizedMessage || issue.sampleMessage).length > LONG_MESSAGE_CHARS
    );
  }

  isExpanded(issue: IssueGroup): boolean {
    return this.expandedIssueIds().has(issue.id);
  }

  toggleIssueExpand(issue: IssueGroup, evt?: Event): void {
    evt?.stopPropagation();
    const next = new Set(this.expandedIssueIds());
    if (next.has(issue.id)) {
      next.delete(issue.id);
    } else {
      next.add(issue.id);
    }
    this.expandedIssueIds.set(next);
  }

  // ---- 10-row pagination ----

  /** Windowed page pills: [1, …, 4, 5, 6, …, 12] */
  pageNumbers(): (number | 'ellipsis')[] {
    const total = this.totalPages();
    const current = this.page();
    if (total <= 7) {
      return Array.from({ length: total }, (_, i) => i);
    }
    const pages: (number | 'ellipsis')[] = [0];
    const lo = Math.max(1, current - 1);
    const hi = Math.min(total - 2, current + 1);
    if (lo > 1) pages.push('ellipsis');
    for (let i = lo; i <= hi; i++) pages.push(i);
    if (hi < total - 2) pages.push('ellipsis');
    pages.push(total - 1);
    return pages;
  }

  onPageSizeChange(event: Event): void {
    const value = Number((event.target as HTMLSelectElement).value);
    if (this.pageSizeOptions.includes(value)) {
      this.pageSize.set(value);
      this.page.set(0);
    }
  }

  prevPage(): void {
    this.page.update((p) => Math.max(0, p - 1));
  }

  nextPage(): void {
    this.page.update((p) => Math.min(this.totalPages() - 1, p + 1));
  }

  formatTime(ts?: string): string {
    if (!ts) return '—';
    const match = ts.match(/(\d{2}:\d{2}:\d{2}(?:[.,]\d{1,3})?)/);
    return match ? match[1] : ts;
  }

  trackIssue(_idx: number, item: IssueGroup): string {
    return item.id;
  }
}
