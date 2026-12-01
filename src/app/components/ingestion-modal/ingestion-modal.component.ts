import { ChangeDetectionStrategy, Component, HostListener, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatProgressBarModule } from '@angular/material/progress-bar';
import { MatTooltipModule } from '@angular/material/tooltip';
import { LogAnalyzerService } from '../../services/log-analyzer.service';
import { LiveLogStreamService } from '../../services/live-log-stream.service';
import { I18nService } from '../../services/i18n.service';

@Component({
  selector: 'app-ingestion-modal',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    MatButtonModule,
    MatIconModule,
    MatProgressBarModule,
    MatTooltipModule,
  ],
  templateUrl: './ingestion-modal.component.html',
  styleUrls: ['./ingestion-modal.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class IngestionModalComponent {
  readonly analyzer = inject(LogAnalyzerService);
  readonly live = inject(LiveLogStreamService);
  readonly i18n = inject(I18nService);

  readonly pasteText = signal<string>('');
  readonly liveChunkText = signal<string>('');
  readonly isDragging = signal<boolean>(false);
  readonly activeTab = signal<'upload' | 'paste' | 'live'>('upload');

  @HostListener('window:keydown', ['$event'])
  handleKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape' && this.analyzer.report()) {
      this.analyzer.closeIngestionModal();
    }
  }

  onDragOver(evt: DragEvent): void {
    evt.preventDefault();
    evt.stopPropagation();
    this.isDragging.set(true);
  }

  onDragLeave(evt: DragEvent): void {
    evt.preventDefault();
    evt.stopPropagation();
    this.isDragging.set(false);
  }

  async onDrop(evt: DragEvent): Promise<void> {
    evt.preventDefault();
    evt.stopPropagation();
    this.isDragging.set(false);

    if (evt.dataTransfer && evt.dataTransfer.files.length > 0) {
      await this.analyzer.addFiles(evt.dataTransfer.files);
      this.analyzer.analyzeLoadedFiles();
    }
  }

  async onFilesSelected(evt: Event): Promise<void> {
    const input = evt.target as HTMLInputElement;
    if (input.files && input.files.length > 0) {
      await this.analyzer.addFiles(input.files);
      this.analyzer.analyzeLoadedFiles();
    }
  }

  analyzePasted(): void {
    const text = this.pasteText().trim();
    if (!text) return;
    this.analyzer.analyzeRawText(text);
  }

  clearPaste(): void {
    this.pasteText.set('');
  }

  pushLiveChunk(): void {
    const text = this.liveChunkText().trim();
    if (!text) return;
    this.live.pushChunk(text);
    this.liveChunkText.set('');
    this.analyzer.closeIngestionModal();
  }

  get lineCount(): number {
    const text = this.pasteText();
    return text ? text.split('\n').length : 0;
  }
}
