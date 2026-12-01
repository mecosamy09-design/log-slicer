import { ChangeDetectionStrategy, Component, effect, inject, signal } from '@angular/core';
import { CommonModule, DOCUMENT } from '@angular/common';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import {
  MatDialog,
  MatDialogConfig,
  MatDialogModule,
  MatDialogRef,
} from '@angular/material/dialog';
import { LogAnalyzerService } from './services/log-analyzer.service';
import { I18nService } from './services/i18n.service';
import { TopHeaderComponent } from './components/top-header/top-header.component';
import { TraceExplorerComponent } from './components/trace-explorer/trace-explorer.component';
import { CrossFileCorrelationComponent } from './components/cross-file-correlation/cross-file-correlation.component';
import { IngestionModalComponent } from './components/ingestion-modal/ingestion-modal.component';
import { AiExplainerService } from './services/ai-explainer.service';
import { AiDiagnosisModalComponent } from './components/ai-diagnosis-modal/ai-diagnosis-modal.component';
import { ScopedErrorsComponent } from './components/scoped-errors/scoped-errors.component';
import { IssueGroupsComponent } from './components/issue-groups/issue-groups.component';
import { SettingsPageComponent } from './components/settings-page/settings-page.component';
import { CriticalIssuesStripComponent } from './components/critical-issues-strip/critical-issues-strip.component';
import { CriticalIssueModalComponent } from './components/critical-issue-modal/critical-issue-modal.component';
import { CriticalIssuesRadarService } from './services/critical-issues-radar.service';
import { ViewLoaderComponent } from './components/view-loader/view-loader.component';

export const AI_DIAGNOSIS_DIALOG_CONFIG: MatDialogConfig = {
  panelClass: 'ai-macos-dialog-panel',
  backdropClass: 'ai-macos-dialog-backdrop',
  enterAnimationDuration: '0ms',
  exitAnimationDuration: '0ms',
  autoFocus: false,
  restoreFocus: true,
  disableClose: true,
  width: '100%',
  maxWidth: '48rem',
};

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [
    CommonModule,
    MatButtonModule,
    MatIconModule,
    MatDialogModule,
    TopHeaderComponent,
    TraceExplorerComponent,
    CrossFileCorrelationComponent,
    IngestionModalComponent,
    SettingsPageComponent,
    ScopedErrorsComponent,
    IssueGroupsComponent,
    CriticalIssuesStripComponent,
    CriticalIssueModalComponent,
    ViewLoaderComponent,
  ],
  templateUrl: './app.html',
  styleUrl: './app.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class App {
  readonly analyzer = inject(LogAnalyzerService);
  readonly i18n = inject(I18nService);
  readonly ai = inject(AiExplainerService);
  readonly radar = inject(CriticalIssuesRadarService);
  private readonly dialog = inject(MatDialog);
  private readonly doc = inject(DOCUMENT);
  private aiDialogRef: MatDialogRef<AiDiagnosisModalComponent> | null = null;

  // Premium view-transition loader state
  readonly isViewTransitioning = signal<boolean>(false);
  readonly isViewTransitionClosing = signal<boolean>(false);
  readonly viewTransitionLabel = signal<string>('');
  private viewTransitionTimer: ReturnType<typeof setTimeout> | null = null;
  private viewTransitionExitTimer: ReturnType<typeof setTimeout> | null = null;
  private lastTrackedView: string | null = null;

  constructor() {
    effect(() => {
      const open = this.ai.isModalOpen();
      const closing = this.ai.isModalClosing();

      if (open && !this.aiDialogRef) {
        const ref = this.dialog.open(AiDiagnosisModalComponent, AI_DIAGNOSIS_DIALOG_CONFIG);
        this.aiDialogRef = ref;

        ref.backdropClick().subscribe(() => {
          this.ai.closeDiagnosisModal();
        });

        ref.afterClosed().subscribe(() => {
          if (this.aiDialogRef === ref) {
            this.aiDialogRef = null;
          }
          if (this.ai.isModalOpen()) {
            this.ai.closeDiagnosisModalImmediate();
          }
        });
      }

      const backdropEl = this.doc.querySelector('.cdk-overlay-backdrop.ai-macos-dialog-backdrop');
      if (backdropEl) {
        backdropEl.classList.toggle('ai-backdrop-closing', closing);
      }

      if (!open && this.aiDialogRef) {
        const ref = this.aiDialogRef;
        this.aiDialogRef = null;
        ref.close();
      }
    });

    // Premium loader overlay on view / tab transitions
    effect(() => {
      const view = this.analyzer.activeView();
      if (!this.analyzer.report() && view !== 'settings') return;
      if (this.lastTrackedView === view) return;
      if (this.lastTrackedView === null) {
        this.lastTrackedView = view;
        return;
      }
      this.lastTrackedView = view;
      this.startViewTransition(view);
    });
  }

  private startViewTransition(view: string): void {
    if (this.viewTransitionTimer) clearTimeout(this.viewTransitionTimer);
    if (this.viewTransitionExitTimer) clearTimeout(this.viewTransitionExitTimer);
    this.isViewTransitionClosing.set(false);
    this.viewTransitionLabel.set(this.getViewLabel(view));
    this.isViewTransitioning.set(true);

    this.viewTransitionTimer = setTimeout(() => {
      this.isViewTransitionClosing.set(true);
      this.viewTransitionExitTimer = setTimeout(() => {
        this.isViewTransitioning.set(false);
        this.isViewTransitionClosing.set(false);
      }, 200);
    }, 440);
  }

  private getViewLabel(view: string): string {
    switch (view) {
      case 'explorer':
        return 'Timeline';
      case 'crossfile':
        return this.i18n.t('tabCrossFile');
      case 'issues':
        return 'Issues';
      case 'scoped':
        return 'Scoped Errors';
      case 'settings':
        return this.i18n.t('settings');
      default:
        return '';
    }
  }
}
