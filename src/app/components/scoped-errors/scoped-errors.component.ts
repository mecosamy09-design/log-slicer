import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatSidenavModule } from '@angular/material/sidenav';
import { MatTooltipModule } from '@angular/material/tooltip';
import { LogAnalyzerService } from '../../services/log-analyzer.service';
import { AiExplainerService } from '../../services/ai-explainer.service';
import { MatchReason, ScopedErrorHit } from '../../utils/scoped-error-filter';

const REASON_LABEL: Record<MatchReason, string> = {
  direct: 'Direct match',
  trace: 'Same traceId',
  errorId: 'Same errorId',
  thread: 'Same thread',
};

/** Errors table default page size + selectable options */
const DEFAULT_PAGE_SIZE = 10;
const PAGE_SIZE_OPTIONS = [10, 25, 50];
/** Messages longer than this collapse to two clamped lines by default */
const LONG_MESSAGE_CHARS = 140;

@Component({
  selector: 'app-scoped-errors',
  standalone: true,
  imports: [CommonModule, MatButtonModule, MatIconModule, MatSidenavModule, MatTooltipModule],
  templateUrl: './scoped-errors.component.html',
  styleUrls: ['./scoped-errors.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ScopedErrorsComponent {
  readonly analyzer = inject(LogAnalyzerService);
  readonly ai = inject(AiExplainerService);

  readonly selected = signal<ScopedErrorHit | null>(null);
  readonly hits = computed(() => this.analyzer.scopedResult().hits);
  readonly result = this.analyzer.scopedResult;

  // 10-row default pagination state
  readonly pageSizeOptions = PAGE_SIZE_OPTIONS;
  readonly pageSize = signal(DEFAULT_PAGE_SIZE);
  readonly page = signal(0);
  readonly totalPages = computed(() =>
    Math.max(1, Math.ceil(this.hits().length / this.pageSize())),
  );

  readonly pagedHits = computed<ScopedErrorHit[]>(() => {
    const start = this.page() * this.pageSize();
    return this.hits().slice(start, start + this.pageSize());
  });

  readonly pageRangeStart = computed(() =>
    this.hits().length === 0 ? 0 : this.page() * this.pageSize() + 1,
  );
  readonly pageRangeEnd = computed(() =>
    Math.min(this.page() * this.pageSize() + this.pageSize(), this.hits().length),
  );

  // Collapsible long content / stack trace rows
  readonly expandedKeys = signal<Set<string>>(new Set());

  constructor() {
    // Reset pagination & collapsed rows whenever the underlying error set changes
    effect(() => {
      this.hits();
      this.page.set(0);
      this.expandedKeys.set(new Set());
      this.selected.set(null);
    });
  }

  reasonLabel(r: MatchReason): string {
    return REASON_LABEL[r];
  }

  open(hit: ScopedErrorHit): void {
    this.selected.set(hit);
  }

  close(): void {
    this.selected.set(null);
  }

  stackLines(hit: ScopedErrorHit): string[] {
    const raw = hit.entry.rawLines ?? [];
    return raw.length > 1 ? raw.slice(1) : [];
  }

  isLong(hit: ScopedErrorHit): boolean {
    return this.stackLines(hit).length > 0 || hit.entry.message.length > LONG_MESSAGE_CHARS;
  }

  hitKey(hit: ScopedErrorHit): string {
    return `${hit.entry.sourceFile ?? ''}:${hit.entry.id}`;
  }

  isExpanded(hit: ScopedErrorHit): boolean {
    return this.expandedKeys().has(this.hitKey(hit));
  }

  toggleExpand(hit: ScopedErrorHit, evt?: Event): void {
    evt?.stopPropagation();
    const key = this.hitKey(hit);
    const set = new Set(this.expandedKeys());
    if (set.has(key)) {
      set.delete(key);
    } else {
      set.add(key);
    }
    this.expandedKeys.set(set);
  }

  time(hit: ScopedErrorHit): string {
    const ts = hit.entry.timestamp;
    if (!ts) return '—';
    const m = ts.match(/(\d{2}:\d{2}:\d{2}(?:[.,]\d+)?)/);
    return m ? m[1] : ts;
  }

  diagnose(hit: ScopedErrorHit, evt?: Event): void {
    evt?.stopPropagation();
    const trace = this.analyzer.traceMap().get(hit.traceId);
    if (trace) this.ai.openDiagnosisModal(trace, hit.entry);
  }

  openInExplorer(hit: ScopedErrorHit): void {
    if (!hit.traceId) return;
    this.analyzer.selectTrace(hit.traceId, hit.entry.lineNumber);
    this.analyzer.setActiveView('explorer');
  }

  copy(text: string): void {
    void navigator.clipboard?.writeText(text);
  }

  trackHit(_i: number, h: ScopedErrorHit): string {
    return this.hitKey(h);
  }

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
}
