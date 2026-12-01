import {
  ChangeDetectionStrategy,
  Component,
  HostListener,
  computed,
  inject,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatTooltipModule } from '@angular/material/tooltip';
import { MatChipsModule } from '@angular/material/chips';
import { CriticalIssuesRadarService } from '../../services/critical-issues-radar.service';
import { I18nService } from '../../services/i18n.service';
import { LogAnalyzerService } from '../../services/log-analyzer.service';

@Component({
  selector: 'app-critical-issue-modal',
  standalone: true,
  imports: [CommonModule, MatButtonModule, MatIconModule, MatTooltipModule, MatChipsModule],
  templateUrl: './critical-issue-modal.component.html',
  styleUrls: ['./critical-issue-modal.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CriticalIssueModalComponent {
  readonly radar = inject(CriticalIssuesRadarService);
  readonly analyzer = inject(LogAnalyzerService);
  readonly i18n = inject(I18nService);

  readonly record = computed(() => this.radar.activeInspectorRecord());
  readonly copiedMessage = signal(false);
  readonly copiedStackTrace = signal(false);
  readonly copiedPayload = signal(false);

  readonly hasWorkspaceTrace = computed(() => {
    const rec = this.record();
    if (!rec?.traceId) return false;
    const report = this.analyzer.report();
    return !!(report && this.analyzer.traceMap().has(rec.traceId));
  });

  @HostListener('window:keydown', ['$event'])
  onKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      this.close();
    }
  }

  close(): void {
    this.radar.closeInspector();
  }

  onBackdropClick(event: MouseEvent): void {
    if ((event.target as HTMLElement).classList.contains('issue-modal-backdrop')) {
      this.close();
    }
  }

  diagnoseWithAi(): void {
    const rec = this.record();
    if (!rec) return;
    this.radar.diagnoseIssue(rec);
    this.close();
  }

  locateInWorkspace(): void {
    const rec = this.record();
    if (!rec) return;
    this.radar.focusIssue(rec);
    this.close();
  }

  copyText(text: string, type: 'msg' | 'stack' | 'payload'): void {
    if (!navigator.clipboard) return;
    navigator.clipboard.writeText(text).then(() => {
      if (type === 'msg') {
        this.copiedMessage.set(true);
        setTimeout(() => this.copiedMessage.set(false), 2000);
      } else if (type === 'stack') {
        this.copiedStackTrace.set(true);
        setTimeout(() => this.copiedStackTrace.set(false), 2000);
      } else {
        this.copiedPayload.set(true);
        setTimeout(() => this.copiedPayload.set(false), 2000);
      }
    });
  }

  downloadSingleIssue(): void {
    const rec = this.record();
    if (!rec) return;
    const jsonStr = JSON.stringify(rec, null, 2);
    const blob = new Blob([jsonStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `critical-issue-${rec.issueId}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }
}
