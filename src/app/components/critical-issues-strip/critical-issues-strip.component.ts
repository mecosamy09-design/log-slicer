import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatTooltipModule } from '@angular/material/tooltip';
import { CriticalIssuesRadarService } from '../../services/critical-issues-radar.service';
import { I18nService } from '../../services/i18n.service';
import { CriticalIssueRecord } from '../../models/critical-issue.model';

@Component({
  selector: 'app-critical-issues-strip',
  standalone: true,
  imports: [CommonModule, MatButtonModule, MatIconModule, MatTooltipModule],
  templateUrl: './critical-issues-strip.component.html',
  styleUrl: './critical-issues-strip.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CriticalIssuesStripComponent {
  readonly radar = inject(CriticalIssuesRadarService);
  readonly i18n = inject(I18nService);

  onCardClick(target: CriticalIssueRecord | string): void {
    if (typeof target === 'string') {
      this.radar.openIssueFromFile(target);
    } else {
      this.radar.inspectIssueFromFile(target);
    }
  }

  onInspect(target: CriticalIssueRecord | string, event: MouseEvent): void {
    event.stopPropagation();
    if (typeof target === 'string') {
      this.radar.openIssueFromFile(target);
    } else {
      this.radar.inspectIssueFromFile(target);
    }
  }

  onDiagnose(record: CriticalIssueRecord, event: MouseEvent): void {
    event.stopPropagation();
    this.radar.diagnoseIssue(record);
  }

  onDownloadFile(event: MouseEvent): void {
    event.stopPropagation();
    this.radar.downloadIssuesJsonl();
  }
}
