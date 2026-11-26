import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ScrollingModule } from '@angular/cdk/scrolling';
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

@Component({
  selector: 'app-scoped-errors',
  standalone: true,
  imports: [CommonModule, ScrollingModule, MatButtonModule, MatIconModule, MatSidenavModule, MatTooltipModule],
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

  time(hit: ScopedErrorHit): string {
    const ts = hit.entry.timestamp;
    if (!ts) return '—';
    const m = ts.match(/(\d{2}:\d{2}:\d{2}(?:[.,]\d+)?)/);
    return m ? m[1] : ts;
  }

  diagnose(hit: ScopedErrorHit | null, evt?: Event): void {
    evt?.stopPropagation();
    const target = hit ?? this.selected() ?? this.hits().find((h) => h.entry.level === 'ERROR') ?? null;
    if (!target) return;
    const trace = this.analyzer.traceMap().get(target.traceId);
    if (trace) this.ai.openDiagnosisModal(trace, target.entry);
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
    return `${h.entry.sourceFile ?? ''}:${h.entry.id}`;
  }
}
