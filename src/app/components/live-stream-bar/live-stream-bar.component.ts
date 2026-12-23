import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ScrollingModule } from '@angular/cdk/scrolling';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatTooltipModule } from '@angular/material/tooltip';
import { LiveStreamTransport } from '../../models/critical-issue.model';
import { LiveStreamRow } from '../../models/log-entry.model';
import { LiveLogStreamService } from '../../services/live-log-stream.service';
import { CriticalIssuesRadarService } from '../../services/critical-issues-radar.service';
import { LogAnalyzerService } from '../../services/log-analyzer.service';
import { I18nService } from '../../services/i18n.service';

@Component({
  selector: 'app-live-stream-bar',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    ScrollingModule,
    MatButtonModule,
    MatIconModule,
    MatTooltipModule,
  ],
  templateUrl: './live-stream-bar.component.html',
  styleUrl: './live-stream-bar.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[class.is-open]': 'expanded()' },
})
export class LiveStreamBarComponent {
  readonly live = inject(LiveLogStreamService);
  readonly radar = inject(CriticalIssuesRadarService);
  readonly analyzer = inject(LogAnalyzerService);
  readonly i18n = inject(I18nService);

  readonly expanded = signal(false);
  readonly urlDraft = signal(this.live.defaultEndpointUrl());
  readonly transportDraft = signal<LiveStreamTransport>(this.live.defaultTransport());

  toggleExpanded(): void {
    const opening = !this.expanded();
    this.expanded.set(opening);
    if (opening && (this.live.status() === 'disconnected' || this.live.status() === 'error')) {
      this.urlDraft.set(this.live.defaultEndpointUrl() || this.live.endpointUrl());
      this.transportDraft.set(this.live.defaultTransport());
    }
  }

  connect(): void {
    this.live.connect(this.urlDraft(), this.transportDraft());
  }

  disconnect(): void {
    this.live.disconnect();
    this.analyzer.endLiveStreamSession();
  }

  clearUrl(): void {
    this.urlDraft.set('');
    this.live.clearStream();
  }

  togglePause(): void {
    this.live.togglePause();
  }

  startSimulation(): void {
    this.live.startSimulation();
  }

  downloadIssuesJsonl(): void {
    this.radar.downloadIssuesJsonl();
  }

  downloadIssuesLog(): void {
    this.radar.downloadIssuesLog();
  }

  clearIssues(): void {
    this.radar.clearAll();
  }

  formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  formatRowTime(row: LiveStreamRow): string {
    if (row.parsedTimeMs !== undefined) {
      const date = new Date(row.parsedTimeMs);
      return `${date.toTimeString().split(' ')[0]}.${String(date.getMilliseconds()).padStart(3, '0')}`;
    }
    return row.timestamp?.slice(11, 23) || '--:--:--.---';
  }

  focusLiveRow(row: LiveStreamRow): void {
    if (!row.traceId) return;
    this.analyzer.selectTrace(row.traceId);
    this.analyzer.setActiveView('explorer');
  }
}
