import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatTooltipModule } from '@angular/material/tooltip';
import { MatDividerModule } from '@angular/material/divider';
import { MatSlideToggleModule } from '@angular/material/slide-toggle';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatSelectModule } from '@angular/material/select';
import { LogAnalyzerService } from '../../services/log-analyzer.service';
import { AiExplainerService, AiProvider } from '../../services/ai-explainer.service';
import { ThemeService, AppTheme } from '../../services/theme.service';
import { I18nService, AppLang } from '../../services/i18n.service';
import { LogPersistenceService } from '../../services/log-persistence.service';
import { LiveLogStreamService } from '../../services/live-log-stream.service';
import { CriticalIssuesRadarService } from '../../services/critical-issues-radar.service';
import { LiveStreamTransport } from '../../models/critical-issue.model';

@Component({
  selector: 'app-settings-page',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    MatButtonModule,
    MatIconModule,
    MatTooltipModule,
    MatDividerModule,
    MatSlideToggleModule,
    MatFormFieldModule,
    MatSelectModule,
  ],
  templateUrl: './settings-page.component.html',
  styleUrls: ['./settings-page.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SettingsPageComponent {
  readonly analyzer = inject(LogAnalyzerService);
  readonly ai = inject(AiExplainerService);
  readonly theme = inject(ThemeService);
  readonly i18n = inject(I18nService);
  readonly persistence = inject(LogPersistenceService);
  readonly live = inject(LiveLogStreamService);
  readonly radar = inject(CriticalIssuesRadarService);

  readonly showGeminiKey = signal<boolean>(false);
  readonly showOpenAiKey = signal<boolean>(false);
  readonly newCustomRegex = signal<string>('');
  readonly clearConfirm = signal<boolean>(false);
  readonly streamUrlDraft = signal<string>(this.live.defaultEndpointUrl());
  readonly streamTransportDraft = signal<LiveStreamTransport>(this.live.defaultTransport());
  readonly streamDefaultsSaved = signal<boolean>(false);
  readonly issuesClearConfirm = signal<boolean>(false);

  // Navigation
  goBack(): void {
    this.analyzer.closeSettingsView();
  }

  // Theme & Language
  setTheme(t: AppTheme): void {
    if (this.theme.theme() !== t) {
      this.theme.toggleTheme();
    }
  }

  setLanguage(l: AppLang): void {
    if (this.i18n.lang() !== l) {
      this.i18n.toggleLang();
    }
  }

  // AI Diagnostic Engine Controls
  setProvider(p: AiProvider): void {
    this.ai.updateConfig({ provider: p });
  }

  toggleShowGeminiKey(): void {
    this.showGeminiKey.update((v) => !v);
  }

  toggleShowOpenAiKey(): void {
    this.showOpenAiKey.update((v) => !v);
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

  refreshOllamaModels(): void {
    this.ai.checkConnection();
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

  setSpeedProfile(profile: 'turbo' | 'balanced' | 'deep'): void {
    this.ai.updateConfig({ speedProfile: profile });
  }

  setNumThread(threads: number): void {
    this.ai.updateConfig({ numThread: threads });
  }

  // Noise Filters
  toggleHealthAndMetrics(): void {
    this.analyzer.toggleHealthAndMetrics();
  }

  toggleSecurityAndAuth(): void {
    this.analyzer.toggleSecurityAndAuth();
  }

  toggleCorsPreflight(): void {
    this.analyzer.toggleCorsPreflight();
  }

  addCustomRegex(): void {
    const val = this.newCustomRegex().trim();
    if (!val) return;
    this.analyzer.addCustomIgnore(val);
    this.newCustomRegex.set('');
  }

  removeCustomRegex(pattern: string): void {
    this.analyzer.removeCustomIgnore(pattern);
  }

  // Live stream defaults
  setStreamTransport(transport: LiveStreamTransport): void {
    this.streamTransportDraft.set(transport);
  }

  saveStreamDefaults(): void {
    this.live.setDefaultEndpointUrl(this.streamUrlDraft());
    this.live.setDefaultTransport(this.streamTransportDraft());
    this.flashStreamDefaultsSaved();
  }

  resetStreamDefaults(): void {
    this.live.resetLiveDefaults();
    this.streamUrlDraft.set(this.live.defaultEndpointUrl());
    this.streamTransportDraft.set(this.live.defaultTransport());
    this.flashStreamDefaultsSaved();
  }

  private flashStreamDefaultsSaved(): void {
    this.streamDefaultsSaved.set(true);
    setTimeout(() => this.streamDefaultsSaved.set(false), 2000);
  }

  // Issues file actions
  exportIssuesJsonl(): void {
    this.radar.downloadIssuesJsonl();
  }

  exportIssuesLog(): void {
    this.radar.downloadIssuesLog();
  }

  requestClearIssues(): void {
    if (!this.issuesClearConfirm()) {
      this.issuesClearConfirm.set(true);
      setTimeout(() => this.issuesClearConfirm.set(false), 4000);
      return;
    }
    this.radar.clearAll();
    this.issuesClearConfirm.set(false);
  }

  // Session & Workspace Reset
  triggerClearSession(): void {
    if (!this.clearConfirm()) {
      this.clearConfirm.set(true);
      setTimeout(() => this.clearConfirm.set(false), 4000);
      return;
    }
    this.analyzer.reset();
    this.persistence.clearSession().catch(() => {});
    this.clearConfirm.set(false);
  }
}
