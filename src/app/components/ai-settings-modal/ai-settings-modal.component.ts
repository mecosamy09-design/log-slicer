import { ChangeDetectionStrategy, Component, HostListener, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatTooltipModule } from '@angular/material/tooltip';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { AiConfig, AiExplainerService, AiProvider } from '../../services/ai-explainer.service';
import { I18nService } from '../../services/i18n.service';

@Component({
  selector: 'app-ai-settings-modal',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    MatButtonModule,
    MatIconModule,
    MatTooltipModule,
    MatFormFieldModule,
    MatInputModule,
  ],
  templateUrl: './ai-settings-modal.component.html',
  styleUrls: ['./ai-settings-modal.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AiSettingsModalComponent {
  readonly ai = inject(AiExplainerService);
  readonly i18n = inject(I18nService);

  readonly copiedCommand = signal<string | null>(null);
  readonly showGeminiKey = signal<boolean>(false);
  readonly showOpenAiKey = signal<boolean>(false);

  toggleShowGeminiKey(): void {
    this.showGeminiKey.update((v) => !v);
  }

  toggleShowOpenAiKey(): void {
    this.showOpenAiKey.update((v) => !v);
  }

  @HostListener('window:keydown', ['$event'])
  handleKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      this.close();
    }
  }

  close(): void {
    this.ai.closeSettings();
  }

  setProvider(p: AiProvider): void {
    this.ai.updateConfig({ provider: p });
  }

  onGeminiKeyChange(key: string): void {
    this.ai.updateConfig({ geminiApiKey: key });
  }

  onGeminiModelChange(model: string): void {
    this.ai.updateConfig({ geminiModel: model });
  }

  onGeminiUrlChange(url: string): void {
    this.ai.updateConfig({ geminiBaseUrl: url });
  }

  onOllamaUrlChange(url: string): void {
    this.ai.updateConfig({ ollamaBaseUrl: url });
  }

  onOllamaModelChange(model: string): void {
    this.ai.updateConfig({ ollamaModel: model });
  }

  onOpenAiUrlChange(url: string): void {
    this.ai.updateConfig({ openaiBaseUrl: url });
  }

  onOpenAiKeyChange(key: string): void {
    this.ai.updateConfig({ openaiApiKey: key });
  }

  onOpenAiModelChange(model: string): void {
    this.ai.updateConfig({ openaiModel: model });
  }

  testConnection(): void {
    this.ai.checkConnection();
  }

  setLanguage(lang: 'ar' | 'en'): void {
    this.ai.updateConfig({ language: lang });
  }

  setSpeedProfile(profile: 'turbo' | 'balanced' | 'deep'): void {
    this.ai.updateConfig({ speedProfile: profile });
  }

  setNumThread(threads: number): void {
    this.ai.updateConfig({ numThread: threads });
  }

  refreshModels(): void {
    this.ai.checkConnection();
  }

  copyRunCommand(): void {
    this.copyCommand('ollama run qwen2.5-coder:1.5b');
  }

  copyServeCommand(): void {
    this.copyCommand('OLLAMA_ORIGINS="*" ollama serve');
  }

  copyCommand(cmd: string): void {
    navigator.clipboard.writeText(cmd).then(() => {
      this.copiedCommand.set(cmd);
      setTimeout(() => {
        if (this.copiedCommand() === cmd) {
          this.copiedCommand.set(null);
        }
      }, 1800);
    });
  }
}
