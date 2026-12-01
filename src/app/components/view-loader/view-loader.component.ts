import { ChangeDetectionStrategy, Component, inject, input } from '@angular/core';
import { MatIconModule } from '@angular/material/icon';
import { I18nService } from '../../services/i18n.service';

@Component({
  selector: 'app-view-loader',
  standalone: true,
  imports: [MatIconModule],
  templateUrl: './view-loader.component.html',
  styleUrl: './view-loader.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ViewLoaderComponent {
  readonly i18n = inject(I18nService);

  /** Human-readable label of the destination view (e.g. "Timeline") */
  readonly label = input<string>('');
  /** True during the smooth macOS-style exit phase */
  readonly closing = input<boolean>(false);
}
