import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatChipsModule } from '@angular/material/chips';
import { LogAnalyzerService } from '../../services/log-analyzer.service';
import { I18nService } from '../../services/i18n.service';
import { N1Pattern } from '../../models/log-entry.model';

@Component({
  selector: 'app-n1-alerts',
  standalone: true,
  imports: [CommonModule, MatButtonModule, MatIconModule, MatChipsModule],
  templateUrl: './n1-alerts.component.html',
  styleUrls: ['./n1-alerts.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class N1AlertsComponent {
  readonly analyzer = inject(LogAnalyzerService);
  readonly i18n = inject(I18nService);

  readonly isCollapsed = signal<boolean>(false);

  toggleCollapse(): void {
    this.isCollapsed.update((v) => !v);
  }

  inspectPattern(pattern: N1Pattern): void {
    this.analyzer.inspectN1Pattern(pattern);
  }
}
