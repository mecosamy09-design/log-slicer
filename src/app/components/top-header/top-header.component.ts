import {
  ChangeDetectionStrategy,
  Component,
  HostListener,
  computed,
  inject,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { MatToolbarModule } from '@angular/material/toolbar';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatTooltipModule } from '@angular/material/tooltip';
import { MatDividerModule } from '@angular/material/divider';
import { MatChipsModule } from '@angular/material/chips';
import { MatMenuModule } from '@angular/material/menu';
import { MatSelectModule } from '@angular/material/select';
import { MatInputModule } from '@angular/material/input';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatSlideToggleModule } from '@angular/material/slide-toggle';
import { SCOPED_FILTER_OPTIONS, ScopedFilterType } from '../../utils/scoped-error-filter';
import { LogAnalyzerService } from '../../services/log-analyzer.service';
import { I18nService } from '../../services/i18n.service';
import { ThemeService } from '../../services/theme.service';
import { AiExplainerService } from '../../services/ai-explainer.service';
import { CriticalIssuesRadarService } from '../../services/critical-issues-radar.service';
import { CriticalIssueRecord } from '../../models/critical-issue.model';
import { AiSettingsModalComponent } from '../ai-settings-modal/ai-settings-modal.component';
import { LiveStreamBarComponent } from '../live-stream-bar/live-stream-bar.component';

@Component({
  selector: 'app-top-header',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    MatToolbarModule,
    MatButtonModule,
    MatIconModule,
    MatTooltipModule,
    MatDividerModule,
    MatChipsModule,
    MatMenuModule,
    MatSelectModule,
    MatInputModule,
    MatFormFieldModule,
    MatSlideToggleModule,
    AiSettingsModalComponent,
    LiveStreamBarComponent,
  ],
  templateUrl: './top-header.component.html',
  styleUrls: ['./top-header.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TopHeaderComponent {
  readonly analyzer = inject(LogAnalyzerService);
  readonly i18n = inject(I18nService);
  readonly theme = inject(ThemeService);
  readonly ai = inject(AiExplainerService);
  readonly radar = inject(CriticalIssuesRadarService);

  readonly isAnalysisMenuOpen = signal(false);
  readonly scopedBarExpanded = signal(false);
  readonly isNotificationCenterOpen = signal(false);

  readonly isAnalysisView = computed(() => {
    const v = this.analyzer.activeView();
    return v === 'crossfile' || v === 'scoped';
  });

  readonly analysisActiveLabel = computed(() => {
    const v = this.analyzer.activeView();
    if (v === 'crossfile') return this.i18n.t('tabCrossFile');
    if (v === 'scoped') return 'Scoped';
    return 'Analysis';
  });

  readonly scopedOptions = SCOPED_FILTER_OPTIONS;
  readonly scopedDraft = signal<string>('');
  private scopedTimer: ReturnType<typeof setTimeout> | null = null;

  readonly scopedPillText = computed(() => {
    const f = this.analyzer.scopedFilter();
    if (!f) return '';
    const opt = SCOPED_FILTER_OPTIONS.find((o) => o.value === f.type);
    const n = this.analyzer.scopedResult().errorCount;
    return `${f.errorsOnly ? 'Filtered Errors' : 'Filtered Logs'} · ${opt?.short ?? 'any ID'}: ${f.value} · ${n} ${n === 1 ? 'error' : 'errors'}`;
  });

  onScopedValueInput(value: string): void {
    this.scopedDraft.set(value);
    if (this.scopedTimer) clearTimeout(this.scopedTimer);
    // light debounce keeps typing smooth on large reports
    this.scopedTimer = setTimeout(() => this.analyzer.setScopedFilter({ value }), 150);
  }

  applyScopedNow(): void {
    if (this.scopedTimer) clearTimeout(this.scopedTimer);
    this.analyzer.setScopedFilter({ value: this.scopedDraft() });
  }

  onScopedTypeChange(type: ScopedFilterType): void {
    this.analyzer.setScopedFilter({ type });
  }

  clearScopedFilter(): void {
    if (this.scopedTimer) clearTimeout(this.scopedTimer);
    this.scopedDraft.set('');
    this.analyzer.clearScopedFilter();
  }

  readonly customRegexInput = signal<string>('');
  readonly isFiltersPopoverOpen = signal<boolean>(false);

  readonly activeFilterCount = computed(() => {
    const cfg = this.analyzer.noiseConfig();
    let count = 0;
    if (cfg.healthAndMetrics) count++;
    if (cfg.securityAndAuth) count++;
    if (cfg.corsPreflight) count++;
    count += cfg.customIgnore.length;
    return count;
  });

  toggleAnalysisMenu(event?: MouseEvent): void {
    event?.stopPropagation();
    this.isAnalysisMenuOpen.update((o) => !o);
    if (this.isAnalysisMenuOpen()) {
      this.isFiltersPopoverOpen.set(false);
      this.isNotificationCenterOpen.set(false);
    }
  }

  closeAnalysisMenu(): void {
    this.isAnalysisMenuOpen.set(false);
  }

  openAnalysisView(view: 'crossfile' | 'scoped'): void {
    this.analyzer.setActiveView(view);
    this.closeAnalysisMenu();
  }

  toggleScopedBar(): void {
    this.scopedBarExpanded.update((o) => !o);
  }

  toggleNotificationCenter(event?: MouseEvent): void {
    if (event) event.stopPropagation();
    this.isNotificationCenterOpen.update((open) => !open);
    if (this.isNotificationCenterOpen()) {
      this.isFiltersPopoverOpen.set(false);
      this.isAnalysisMenuOpen.set(false);
    }
  }

  closeNotificationCenter(): void {
    this.isNotificationCenterOpen.set(false);
  }

  openIssueFromFile(issueIdOrRecord: string | CriticalIssueRecord, event?: MouseEvent): void {
    if (event) event.stopPropagation();
    if (typeof issueIdOrRecord === 'string') {
      this.radar.openIssueFromFile(issueIdOrRecord);
    } else {
      this.radar.inspectIssueFromFile(issueIdOrRecord);
    }
    this.closeNotificationCenter();
  }

  diagnoseIssue(record: CriticalIssueRecord, event?: MouseEvent): void {
    if (event) event.stopPropagation();
    this.radar.diagnoseIssue(record);
    this.closeNotificationCenter();
  }

  markAllAsRead(event?: MouseEvent): void {
    if (event) event.stopPropagation();
    this.radar.markAllAsRead();
  }

  clearAllIssues(event?: MouseEvent): void {
    if (event) event.stopPropagation();
    this.radar.clearAll();
  }

  downloadIssuesJsonl(event?: MouseEvent): void {
    if (event) event.stopPropagation();
    this.radar.downloadIssuesJsonl();
  }

  downloadIssuesLog(event?: MouseEvent): void {
    if (event) event.stopPropagation();
    this.radar.downloadIssuesLog();
  }

  @HostListener('document:click', ['$event'])
  onDocumentClick(event: MouseEvent): void {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    if (this.isNotificationCenterOpen() && !target.closest('.header-notification-anchor')) {
      this.closeNotificationCenter();
    }
    if (this.isFiltersPopoverOpen() && !target.closest('.filters-popover-anchor')) {
      this.closeFiltersPopover();
    }
    if (this.isAnalysisMenuOpen() && !target.closest('.view-nav-more-anchor')) {
      this.closeAnalysisMenu();
    }
  }

  @HostListener('window:keydown', ['$event'])
  handleKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      if (this.isNotificationCenterOpen()) this.closeNotificationCenter();
      if (this.isFiltersPopoverOpen()) this.isFiltersPopoverOpen.set(false);
      if (this.isAnalysisMenuOpen()) this.isAnalysisMenuOpen.set(false);
    }
    const isInput = ['INPUT', 'TEXTAREA'].includes((event.target as HTMLElement)?.tagName);
    if (!isInput && event.key === '[') {
      this.analyzer.toggleSidebar();
    } else if ((event.ctrlKey || event.metaKey) && (event.key === 'b' || event.key === 'B')) {
      event.preventDefault();
      this.analyzer.toggleSidebar();
    }
  }

  toggleFiltersPopover(event?: MouseEvent): void {
    event?.stopPropagation();
    this.isFiltersPopoverOpen.update((open) => !open);
    if (this.isFiltersPopoverOpen()) {
      this.isAnalysisMenuOpen.set(false);
      this.isNotificationCenterOpen.set(false);
    }
  }

  closeFiltersPopover(): void {
    this.isFiltersPopoverOpen.set(false);
  }

  addCustomRule(): void {
    const val = this.customRegexInput().trim();
    if (!val) return;
    this.analyzer.addCustomIgnore(val);
    this.customRegexInput.set('');
  }

  focusSlowestTrace(): void {
    const slowest =
      this.analyzer.report()?.slowestTraces?.[0] || this.analyzer.report()?.traces?.[0];
    if (slowest) {
      this.analyzer.selectTrace(slowest.traceId);
      this.analyzer.setActiveView('explorer');
    }
  }

  diagnoseCurrentThread(): void {
    const trace = this.analyzer.selectedTrace();
    if (trace) {
      this.ai.openDiagnosisModal(trace);
    }
  }
}
