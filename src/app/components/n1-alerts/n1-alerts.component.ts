import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatChipsModule } from '@angular/material/chips';
import { MatTooltipModule } from '@angular/material/tooltip';
import { ScrollingModule } from '@angular/cdk/scrolling';
import { LogAnalyzerService } from '../../services/log-analyzer.service';
import { I18nService } from '../../services/i18n.service';
import { AiExplainerService } from '../../services/ai-explainer.service';
import { N1Pattern } from '../../models/log-entry.model';

@Component({
  selector: 'app-n1-alerts',
  standalone: true,
  imports: [
    CommonModule,
    MatButtonModule,
    MatIconModule,
    MatChipsModule,
    MatTooltipModule,
    ScrollingModule,
  ],
  templateUrl: './n1-alerts.component.html',
  styleUrls: ['./n1-alerts.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class N1AlertsComponent {
  readonly analyzer = inject(LogAnalyzerService);
  readonly i18n = inject(I18nService);
  readonly ai = inject(AiExplainerService);

  /** Report-wide Detected N+1 Bottleneck Anti-Patterns (O(1) reference to pre-indexed report list) */
  readonly patterns = computed<N1Pattern[]>(() => this.analyzer.report()?.n1Patterns ?? []);

  inspectPattern(pattern: N1Pattern): void {
    this.analyzer.inspectN1Pattern(pattern);
    this.analyzer.sidebarTab.set('traces');
  }

  diagnosePattern(pattern: N1Pattern): void {
    const trace = this.analyzer.traceMap().get(pattern.traceId);
    if (trace) {
      this.ai.openDiagnosisModal(trace);
    }
  }

  trackByPatternId(_index: number, pattern: N1Pattern): string {
    return pattern.id;
  }
}
