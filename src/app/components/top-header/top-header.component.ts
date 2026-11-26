import { ChangeDetectionStrategy, Component, HostListener, computed, inject, signal } from '@angular/core';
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
import { AiSettingsModalComponent } from '../ai-settings-modal/ai-settings-modal.component';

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
  readonly showCustomInput = signal<boolean>(false);
  readonly isFiltersPopoverOpen = signal<boolean>(false);
  readonly isNavMenuOpen = signal<boolean>(false);

  readonly activeFilterCount = computed(() => {
    const cfg = this.analyzer.noiseConfig();
    let count = 0;
    if (cfg.healthAndMetrics) count++;
    if (cfg.securityAndAuth) count++;
    if (cfg.corsPreflight) count++;
    count += cfg.customIgnore.length;
    return count;
  });

  @HostListener('window:keydown', ['$event'])
  handleKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      if (this.isFiltersPopoverOpen()) this.isFiltersPopoverOpen.set(false);
      if (this.isNavMenuOpen()) this.isNavMenuOpen.set(false);
    }
    const isInput = ['INPUT', 'TEXTAREA'].includes((event.target as HTMLElement)?.tagName);
    if (!isInput && event.key === '[') {
      this.analyzer.toggleSidebar();
    } else if ((event.ctrlKey || event.metaKey) && (event.key === 'b' || event.key === 'B')) {
      event.preventDefault();
      this.analyzer.toggleSidebar();
    }
  }

  toggleNavMenu(): void {
    this.isNavMenuOpen.update((open) => !open);
  }

  closeNavMenu(): void {
    this.isNavMenuOpen.set(false);
  }

  toggleFiltersPopover(): void {
    this.isFiltersPopoverOpen.update((open) => !open);
  }

  closeFiltersPopover(): void {
    this.isFiltersPopoverOpen.set(false);
  }

  addCustomRule(): void {
    const val = this.customRegexInput().trim();
    if (!val) return;
    this.analyzer.addCustomIgnore(val);
    this.customRegexInput.set('');
    this.showCustomInput.set(false);
  }

  focusSlowestTrace(): void {
    const slowest = this.analyzer.report()?.slowestTraces?.[0] || this.analyzer.report()?.traces?.[0];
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
