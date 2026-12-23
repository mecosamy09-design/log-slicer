import { Injectable, computed, effect, inject, signal } from '@angular/core';
import { DiagnosisType, IssueGroup, LogEntry, Trace, TraceDiagnosis } from '../models/log-entry.model';
import { LogSanitizerService } from './log-sanitizer.service';
import {
  classifyDiagnosisFromEvidence,
  parseAiTypeToken,
  reconcileDiagnosisType,
} from '../utils/diagnosis-classification';
import { extractTraceDiagnosticSummary, parseCleanStackTrace } from '../utils/trace-diagnostics';

export type AiProvider = 'ollama' | 'gemini' | 'openai_compatible';
export type AiExplanationLang = 'ar' | 'en';
export type AiConnectionStatus = 'connected' | 'checking' | 'disconnected';
export type AiSpeedProfile = 'turbo' | 'balanced' | 'deep';

export interface AiChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
  isStreaming?: boolean;
}

export type DraftChannel = 'teams_slack' | 'jira_ticket' | 'email' | 'git_pr';

export interface ChannelDraft {
  channel: DraftChannel;
  title: string;
  badge: string;
  content: string;
  timestamp: number;
  isStreaming?: boolean;
}

export interface AiConfig {
  provider: AiProvider;
  ollamaBaseUrl: string;
  ollamaModel: string;
  openaiBaseUrl: string;
  openaiApiKey: string;
  openaiModel: string;
  geminiApiKey: string;
  geminiModel: string;
  geminiBaseUrl: string;
  language: AiExplanationLang;
  speedProfile: AiSpeedProfile;
  numThread: number;
  keepAlive: string;
}

const DEFAULT_AI_CONFIG: AiConfig = {
  provider: 'gemini',
  ollamaBaseUrl: 'http://localhost:11434',
  ollamaModel: 'qwen2.5-coder:1.5b',
  openaiBaseUrl: 'https://api.openai.com/v1',
  openaiApiKey: '',
  openaiModel: 'gpt-4o-mini',
  geminiApiKey: '',
  geminiModel: 'gemini-3.8-flash',
  geminiBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  language: 'en',
  speedProfile: 'turbo',
  numThread: 4,
  keepAlive: '30m',
};

/**
 * Normalizes any variation of Gemini URL, Model, or Key provided by the user.
 * Supports:
 * - Bare base URL: https://generativelanguage.googleapis.com/v1beta
 * - Origin only: https://generativelanguage.googleapis.com
 * - OpenAI-style path: https://generativelanguage.googleapis.com/v1beta/openai
 * - Full endpoint: https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent?key=...
 */
export function normalizeGeminiConfig(
  baseUrl: string,
  model: string,
  apiKey: string
): {
  normalizedBaseUrl: string;
  normalizedModel: string;
  extractedKey: string;
} {
  let cleanUrl = (baseUrl || '').trim();
  let cleanModel = (model || '').trim() || 'gemini-3.8-flash';
  let cleanKey = (apiKey || '').trim();

  // If apiKey was embedded as query param ?key=... in the URL
  if (cleanUrl.includes('key=')) {
    try {
      const parsed = new URL(cleanUrl);
      const urlKey = parsed.searchParams.get('key');
      if (urlKey && !cleanKey) {
        cleanKey = urlKey;
      }
      parsed.searchParams.delete('key');
      cleanUrl = parsed.toString().replace(/\?$/, '');
    } catch {
      // ignore
    }
  }

  // If user pasted a full generateContent or streamGenerateContent URL:
  const modelMatch = cleanUrl.match(/\/models\/([a-zA-Z0-9_\-.]+)(?::(generateContent|streamGenerateContent))?/);
  if (modelMatch && modelMatch[1]) {
    cleanModel = modelMatch[1];
    cleanUrl = cleanUrl.replace(/\/models\/.*$/, '');
  }

  // Strip OpenAI compatibility suffix if present
  cleanUrl = cleanUrl.replace(/\/openai(?:\/chat\/completions)?\/?$/, '');

  // Strip trailing slashes
  cleanUrl = cleanUrl.replace(/\/+$/, '');

  // Ensure base URL has /v1beta if it's just generativelanguage.googleapis.com
  if (cleanUrl === 'https://generativelanguage.googleapis.com' || cleanUrl === 'http://generativelanguage.googleapis.com') {
    cleanUrl = `${cleanUrl}/v1beta`;
  }
  if (!cleanUrl) {
    cleanUrl = 'https://generativelanguage.googleapis.com/v1beta';
  }

  return {
    normalizedBaseUrl: cleanUrl,
    normalizedModel: cleanModel,
    extractedKey: cleanKey,
  };
}

const FRAMEWORK_NOISE_PATTERNS = [
  'org.springframework.cglib',
  'org.springframework.aop.',
  'org.springframework.transaction.interceptor.',
  'org.springframework.security.web.',
  'org.springframework.web.filter.',
  'org.springframework.web.servlet.FrameworkServlet',
  'org.springframework.web.servlet.DispatcherServlet',
  'jdk.internal.',
  'java.base/',
  'java.lang.reflect.',
  'sun.reflect.',
  'org.apache.catalina.',
  'org.apache.tomcat.',
  'org.apache.coyote.',
  'jakarta.servlet.',
  'javax.servlet.',
  'org.hibernate.internal.',
  'io.undertow.',
  'org.jboss.',
  'org.eclipse.jetty.',
  'io.netty.',
  'reactor.core.publisher.',
];

@Injectable({
  providedIn: 'root',
})
export class AiExplainerService {
  static readonly MODAL_EXIT_MS = 180;

  private readonly sanitizer = inject(LogSanitizerService);
  private abortController: AbortController | null = null;
  private modalCloseTimer: ReturnType<typeof setTimeout> | null = null;

  // Configuration Signals
  readonly config = signal<AiConfig>(this.loadConfig());

  // Connection & Model State
  readonly connectionStatus = signal<AiConnectionStatus>('disconnected');
  readonly connectionError = signal<string | null>(null);
  readonly availableModels = signal<string[]>(['qwen2.5-coder:1.5b']);

  // Centered Modal & Diagnosis State
  readonly isModalOpen = signal<boolean>(false);
  readonly isModalClosing = signal<boolean>(false);
  readonly activeTrace = signal<Trace | null>(null);
  readonly activeEntry = signal<LogEntry | null>(null);
  readonly activeIssueGroup = signal<IssueGroup | null>(null);
  readonly currentDiagnosis = signal<TraceDiagnosis | null>(null);
  readonly diagnosesCache = signal<Map<string, TraceDiagnosis>>(new Map());

  // Multi-Turn Follow-Up Discussion State
  readonly chatMessages = signal<AiChatMessage[]>([]);
  readonly activeChannelDraft = signal<ChannelDraft | null>(null);

  // Streaming & Analysis State
  readonly isDrawerOpen = signal<boolean>(false);
  readonly isSettingsOpen = signal<boolean>(false);
  readonly isStreaming = signal<boolean>(false);
  readonly streamingText = signal<string>('');
  readonly activeTraceId = signal<string | null>(null);
  readonly error = signal<string | null>(null);

  // Live Performance & Speed Telemetry
  readonly streamingDurationSec = signal<number>(0);
  readonly streamingTokensCount = signal<number>(0);
  readonly streamingTokensPerSec = signal<number>(0);

  // Computed helper properties
  readonly activeModelName = computed(() => {
    const cfg = this.config();
    if (cfg.provider === 'ollama') return cfg.ollamaModel;
    if (cfg.provider === 'gemini') return cfg.geminiModel || 'gemini-3.8-flash';
    return cfg.openaiModel;
  });

  constructor() {
    // Save config whenever it changes
    effect(() => {
      this.saveConfig(this.config());
    });

    // Check connection on initialization
    this.checkConnection();
  }

  private loadConfig(): AiConfig {
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        const stored = localStorage.getItem('logslicer_ai_config');
        if (stored) {
          const parsed = JSON.parse(stored);
          const cfg: AiConfig = { ...DEFAULT_AI_CONFIG, ...parsed };

          // Auto-migrate if user put Gemini credentials in OpenAI fields
          const isOpenAiGoogle =
            (cfg.openaiBaseUrl && cfg.openaiBaseUrl.includes('google')) ||
            (cfg.openaiApiKey && cfg.openaiApiKey.startsWith('AIzaSy')) ||
            (cfg.openaiModel && cfg.openaiModel.startsWith('gemini'));

          if (isOpenAiGoogle && !cfg.geminiApiKey) {
            cfg.geminiApiKey = cfg.openaiApiKey;
            cfg.geminiBaseUrl = cfg.openaiBaseUrl;
            cfg.geminiModel = cfg.openaiModel.startsWith('gemini') ? cfg.openaiModel : 'gemini-3.8-flash';
            cfg.provider = 'gemini';
          } else if (cfg.geminiApiKey && cfg.geminiApiKey.trim()) {
            if (parsed.provider === 'gemini' || !parsed.provider) {
              cfg.provider = 'gemini';
            }
          }
          // Gemini 1.x and 2.0 models are retired, so a saved choice of one would always fail
          if (/^gemini-(1\.|2\.0)/.test(cfg.geminiModel)) {
            cfg.geminiModel = DEFAULT_AI_CONFIG.geminiModel;
          }
          return cfg;
        }
      } catch {
        // use default
      }
    }
    return { ...DEFAULT_AI_CONFIG };
  }

  private saveConfig(cfg: AiConfig): void {
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        localStorage.setItem('logslicer_ai_config', JSON.stringify(cfg));
      } catch {
        // ignore
      }
    }
  }

  updateConfig(partial: Partial<AiConfig>): void {
    this.config.update((curr) => ({ ...curr, ...partial }));
    this.checkConnection();
  }

  setSpeedProfile(profile: AiSpeedProfile): void {
    this.updateConfig({ speedProfile: profile });
  }

  setNumThread(threads: number): void {
    this.updateConfig({ numThread: threads });
  }

  openSettings(): void {
    this.isSettingsOpen.set(true);
    this.checkConnection();
  }

  closeSettings(): void {
    this.isSettingsOpen.set(false);
  }

  toggleDrawer(): void {
    this.isDrawerOpen.update((open) => !open);
  }

  closeDrawer(): void {
    this.isDrawerOpen.set(false);
    this.cancelStreaming();
  }

  // Check if a specific Trace ID has already been analyzed in this session
  isTraceDiagnosed(traceId: string, lang = this.config().language): boolean {
    return this.diagnosesCache().has(`${traceId}:${lang}`) || this.diagnosesCache().has(traceId);
  }

  // Get cached diagnosis for a trace
  getTraceDiagnosis(traceId: string, lang = this.config().language): TraceDiagnosis | undefined {
    return this.diagnosesCache().get(`${traceId}:${lang}`) || this.diagnosesCache().get(traceId);
  }

  /**
   * Opens the centered diagnosis modal for a specific trace or specific log entry.
   * If already diagnosed in current language and force is false, displays cached result immediately.
   */
  openDiagnosisModal(
    trace: Trace,
    entryOrForce?: boolean | LogEntry,
    force = false,
    targetLang?: AiExplanationLang
  ): void {
    if (entryOrForce && typeof entryOrForce === 'object' && 'id' in entryOrForce) {
      this.diagnoseEntry(entryOrForce, trace, force, targetLang);
      return;
    }
    const isForced = typeof entryOrForce === 'boolean' ? entryOrForce : force;
    if (targetLang && targetLang !== this.config().language) {
      this.config.update((c) => ({ ...c, language: targetLang }));
    }
    const lang = this.config().language;
    if (this.modalCloseTimer) {
      clearTimeout(this.modalCloseTimer);
      this.modalCloseTimer = null;
    }
    this.isModalClosing.set(false);
    this.activeIssueGroup.set(null);
    this.activeTrace.set(trace);
    this.activeTraceId.set(trace.traceId);
    this.activeEntry.set(null);
    this.chatMessages.set([]);
    this.activeChannelDraft.set(null);
    this.isModalOpen.set(true);
    this.error.set(null);

    const cacheKey = `${trace.traceId}:${lang}`;
    const cached = this.diagnosesCache().get(cacheKey) || (!isForced ? this.diagnosesCache().get(trace.traceId) : undefined);
    if (cached && !isForced) {
      this.currentDiagnosis.set({ ...cached, isLiveStreaming: false, activeSection: 'none' });
      return;
    }

    // Immediate 0ms context render: pre-populate diagnosis from trace heuristics
    const initial = this.parseIncrementalSections('', trace, true);
    this.currentDiagnosis.set(initial);

    this.diagnoseTrace(trace, isForced, lang);
  }

  /**
   * Diagnoses a specific log entry (line / step) within a trace, providing root cause and fix steps.
   */
  diagnoseEntry(entry: LogEntry, trace: Trace, force = false, targetLang?: AiExplanationLang): void {
    if (targetLang && targetLang !== this.config().language) {
      this.config.update((c) => ({ ...c, language: targetLang }));
    }
    if (this.modalCloseTimer) {
      clearTimeout(this.modalCloseTimer);
      this.modalCloseTimer = null;
    }
    this.isModalClosing.set(false);
    const lang = this.config().language;
    this.activeIssueGroup.set(null);
    this.activeTrace.set(trace);
    this.activeTraceId.set(trace.traceId);
    this.activeEntry.set(entry);
    this.chatMessages.set([]);
    this.activeChannelDraft.set(null);
    this.isModalOpen.set(true);
    this.error.set(null);

    const cacheKey = `${trace.traceId}:entry:${entry.id}:${lang}`;
    const cached = this.diagnosesCache().get(cacheKey) || (!force ? this.diagnosesCache().get(`${trace.traceId}:entry:${entry.id}`) : undefined);
    if (cached && !force) {
      this.currentDiagnosis.set({ ...cached, isLiveStreaming: false, activeSection: 'none' });
      return;
    }

    // Immediate 0ms context render: pre-populate entry-targeted diagnosis
    const initial = this.parseIncrementalSections('', trace, true, entry);
    this.currentDiagnosis.set(initial);

    this.diagnoseTrace(trace, force, lang, entry);
  }

  /**
   * Opens the AI diagnosis modal for a Sentry-style Grouped Issue cluster, passing
   * the grouped error summary, occurrence count, affected traces/services/threads,
   * and representative stack trace/context (sanitized through LogSanitizerService).
   */
  diagnoseIssueGroup(
    issue: IssueGroup,
    representativeTrace?: Trace | null,
    force = false,
    targetLang?: AiExplanationLang
  ): void {
    if (targetLang && targetLang !== this.config().language) {
      this.config.update((c) => ({ ...c, language: targetLang }));
    }
    if (this.modalCloseTimer) {
      clearTimeout(this.modalCloseTimer);
      this.modalCloseTimer = null;
    }
    const lang = this.config().language;

    const synthesizedTrace: Trace = representativeTrace ?? {
      traceId: issue.representativeTraceId || issue.traceIds[0] || issue.id,
      entries: [issue.representativeEntry],
      startTime: issue.firstSeen,
      endTime: issue.lastSeen,
      durationMs: issue.representativeEntry.durationMs ?? 0,
      services: issue.services.length > 0 ? issue.services : [issue.representativeEntry.service],
      serviceHops: issue.services.length > 0 ? issue.services : [issue.representativeEntry.service],
      sourceFiles:
        issue.sourceFiles.length > 0
          ? issue.sourceFiles
          : [issue.representativeEntry.sourceFile || 'service.log'],
      fileHops:
        issue.sourceFiles.length > 0
          ? issue.sourceFiles
          : [issue.representativeEntry.sourceFile || 'service.log'],
      fileContributions: [],
      n1Patterns: [],
      hasN1: false,
      logCount: issue.occurrences,
      waterfallSteps: [],
      criticalCount: issue.occurrences,
      warningCount: 0,
      threadNames: issue.threadNames,
    };

    this.isModalClosing.set(false);
    this.activeIssueGroup.set(issue);
    this.activeTrace.set(synthesizedTrace);
    this.activeTraceId.set(synthesizedTrace.traceId);
    this.activeEntry.set(issue.representativeEntry);
    this.chatMessages.set([]);
    this.activeChannelDraft.set(null);
    this.isModalOpen.set(true);
    this.error.set(null);

    const cacheKey = `issue:${issue.id}:${lang}`;
    const cached =
      this.diagnosesCache().get(cacheKey) ||
      (!force ? this.diagnosesCache().get(`issue:${issue.id}`) : undefined);
    if (cached && !force) {
      this.currentDiagnosis.set({ ...cached, isLiveStreaming: false, activeSection: 'none' });
      return;
    }

    const initial = this.parseIncrementalSections(
      '',
      synthesizedTrace,
      true,
      issue.representativeEntry,
      issue
    );
    this.currentDiagnosis.set(initial);

    this.diagnoseTrace(synthesizedTrace, force, lang, issue.representativeEntry, issue);
  }

  /**
   * Switches language inside the open modal, retrieving from cache in 0ms or streaming anew.
   */
  switchModalLanguage(targetLang: AiExplanationLang): void {
    if (this.config().language === targetLang) return;
    this.config.update((c) => ({ ...c, language: targetLang }));
    const trace = this.activeTrace();
    if (!trace) return;

    this.cancelStreaming();
    const issue = this.activeIssueGroup();
    const entry = this.activeEntry();
    const cacheKey = issue
      ? `issue:${issue.id}:${targetLang}`
      : entry
      ? `${trace.traceId}:entry:${entry.id}:${targetLang}`
      : `${trace.traceId}:${targetLang}`;
    const cached = this.diagnosesCache().get(cacheKey);
    if (cached) {
      this.currentDiagnosis.set({ ...cached, isLiveStreaming: false, activeSection: 'none' });
      return;
    }

    const initial = this.parseIncrementalSections(
      '',
      trace,
      true,
      entry || undefined,
      issue || undefined
    );
    this.currentDiagnosis.set(initial);
    this.diagnoseTrace(trace, true, targetLang, entry || undefined, issue || undefined);
  }

  closeDiagnosisModal(): void {
    this.cancelStreaming();
    if (!this.isModalOpen()) {
      this.isModalClosing.set(false);
      return;
    }
    if (this.isModalClosing()) return;
    this.isModalClosing.set(true);
    if (this.modalCloseTimer) {
      clearTimeout(this.modalCloseTimer);
    }
    this.modalCloseTimer = setTimeout(() => {
      this.isModalOpen.set(false);
      this.isModalClosing.set(false);
      this.modalCloseTimer = null;
    }, AiExplainerService.MODAL_EXIT_MS);
  }

  closeDiagnosisModalImmediate(): void {
    if (this.modalCloseTimer) {
      clearTimeout(this.modalCloseTimer);
      this.modalCloseTimer = null;
    }
    this.cancelStreaming();
    this.isModalClosing.set(false);
    this.isModalOpen.set(false);
  }

  abortStreaming(): void {
    this.cancelStreaming();
  }

  cancelStreaming(): void {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.isStreaming.set(false);
    this.currentDiagnosis.update((curr) =>
      curr ? { ...curr, isLiveStreaming: false, activeSection: 'none' } : null
    );
    this.chatMessages.update((msgs) =>
      msgs.map((m) => (m.isStreaming ? { ...m, isStreaming: false } : m))
    );
    this.activeChannelDraft.update((d) => (d ? { ...d, isStreaming: false } : null));
  }

  resetChat(): void {
    this.cancelStreaming();
    this.chatMessages.set([]);
    this.activeChannelDraft.set(null);
  }

  clearChannelDraft(): void {
    this.activeChannelDraft.set(null);
  }

  /**
   * Force re-analyzing a trace (or active entry / grouped issue)
   */
  reAnalyzeTrace(trace: Trace): void {
    this.chatMessages.set([]);
    this.activeChannelDraft.set(null);
    const issue = this.activeIssueGroup();
    const entry = this.activeEntry();
    if (issue) {
      this.diagnoseIssueGroup(issue, trace, true);
    } else if (entry) {
      this.diagnoseEntry(entry, trace, true);
    } else {
      this.diagnoseTrace(trace, true);
    }
  }

  /**
   * Pings the active provider to verify connectivity and discover installed models.
   */
  async checkConnection(): Promise<void> {
    const cfg = this.config();

    // 1. Google Gemini Provider
    if (cfg.provider === 'gemini') {
      const apiKey = (cfg.geminiApiKey || cfg.openaiApiKey || '').trim();
      if (!apiKey) {
        this.connectionStatus.set('disconnected');
        this.connectionError.set('Gemini API key is required. Get a free API key at aistudio.google.com.');
        return;
      }

      this.connectionStatus.set('checking');
      this.connectionError.set(null);

      const rawUrl = cfg.geminiBaseUrl || 'https://generativelanguage.googleapis.com/v1beta';
      const { normalizedBaseUrl, extractedKey } = normalizeGeminiConfig(rawUrl, cfg.geminiModel, apiKey);

      try {
        const testUrl = `${normalizedBaseUrl}/models?key=${encodeURIComponent(extractedKey)}`;
        const res = await fetch(testUrl, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            'x-goog-api-key': extractedKey,
          },
        });

        if (!res.ok) {
          let errText = '';
          try {
            const errJson = await res.json();
            errText = errJson.error?.message || errJson.message || res.statusText;
          } catch {
            errText = await res.text().catch(() => res.statusText);
          }
          throw new Error(`HTTP ${res.status}: ${errText}`);
        }

        const data = await res.json();
        if (Array.isArray(data.models) && data.models.length > 0) {
          const modelNames = data.models
            .map((m: { name?: string }) => (m.name ? m.name.replace(/^models\//, '') : ''))
            .filter((name: string) => name.includes('gemini'));
          if (modelNames.length > 0) {
            this.availableModels.set(modelNames);
          }
        }

        this.connectionStatus.set('connected');
        this.connectionError.set(null);
      } catch (err: unknown) {
        this.connectionStatus.set('disconnected');
        const msg = err instanceof Error ? err.message : String(err);
        this.connectionError.set(`Gemini API Error: ${msg}. Verify your API key at aistudio.google.com.`);
      }
      return;
    }

    // 2. OpenAI-Compatible Provider (with auto-detection for Gemini)
    if (cfg.provider === 'openai_compatible') {
      const isGoogle =
        (cfg.openaiBaseUrl && cfg.openaiBaseUrl.includes('google')) ||
        (cfg.openaiApiKey && cfg.openaiApiKey.startsWith('AIzaSy')) ||
        (cfg.openaiModel && cfg.openaiModel.startsWith('gemini'));

      if (isGoogle) {
        const apiKey = (cfg.openaiApiKey || cfg.geminiApiKey || '').trim();
        if (!apiKey) {
          this.connectionStatus.set('disconnected');
          this.connectionError.set('Gemini API key is required in API Key field.');
          return;
        }

        this.connectionStatus.set('checking');
        this.connectionError.set(null);

        try {
          const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`, {
            headers: { 'x-goog-api-key': apiKey },
          });

          if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            throw new Error(err.error?.message || res.statusText);
          }

          this.connectionStatus.set('connected');
          this.connectionError.set(null);
        } catch (err: unknown) {
          this.connectionStatus.set('disconnected');
          const msg = err instanceof Error ? err.message : String(err);
          this.connectionError.set(`Gemini API Error: ${msg}`);
        }
        return;
      }

      if (!cfg.openaiApiKey) {
        this.connectionStatus.set('disconnected');
        this.connectionError.set('API key required for OpenAI compatible provider.');
      } else {
        this.connectionStatus.set('connected');
        this.connectionError.set(null);
      }
      return;
    }

    // 3. Ollama Provider ping via GET /api/tags
    this.connectionStatus.set('checking');
    this.connectionError.set(null);

    const baseUrl = cfg.ollamaBaseUrl.replace(/\/+$/, '');
    const tagsUrl = `${baseUrl}/api/tags`;

    try {
      const response = await fetch(tagsUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });

      if (!response.ok) {
        throw new Error(`Ollama returned HTTP ${response.status}: ${response.statusText}`);
      }

      const data = await response.json();
      if (Array.isArray(data.models) && data.models.length > 0) {
        const modelNames = data.models.map(
          (m: { name?: string; model?: string }) => m.name || m.model || ''
        );
        this.availableModels.set(modelNames.filter(Boolean));

        if (!modelNames.includes(cfg.ollamaModel) && modelNames.length > 0) {
          const preferred =
            modelNames.find((m: string) => m.includes('qwen') || m.includes('coder')) ||
            modelNames[0];
          this.updateConfig({ ollamaModel: preferred });
        }
      }

      this.connectionStatus.set('connected');
      this.connectionError.set(null);
      this.prewarmModel();
    } catch (err: unknown) {
      this.connectionStatus.set('disconnected');
      const msg = err instanceof Error ? err.message : String(err);
      this.connectionError.set(
        `Unable to reach Ollama at ${baseUrl} (${msg}). Ensure Ollama is running and CORS is permitted.`
      );
    }
  }

  /**
   * Pre-loads the selected model into host RAM with keep_alive to eliminate cold-start load delays.
   */
  async prewarmModel(): Promise<void> {
    const cfg = this.config();
    if (cfg.provider !== 'ollama') return;
    const baseUrl = cfg.ollamaBaseUrl.replace(/\/+$/, '');
    try {
      await fetch(`${baseUrl}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: cfg.ollamaModel || 'qwen2.5-coder:1.5b',
          keep_alive: cfg.keepAlive || '30m',
        }),
      });
    } catch {
      // non-blocking prewarm
    }
  }

  /**
   * Filters out framework reflection frames from stack traces, prioritizing
   * Caused by headers and com.fawry.* / c.f.* frames when present.
   */
  filterStackTrace(rawLines: string[]): string[] {
    if (!rawLines || rawLines.length === 0) return [];
    const fawryOrCauseFrames: string[] = [];
    const applicationFrames: string[] = [];

    for (const line of rawLines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('... ')) continue;

      const isCausedBy = trimmed.startsWith('Caused by:');
      const isFawry =
        trimmed.includes('com.fawry.') ||
        trimmed.includes('at c.f.') ||
        trimmed.includes('at com.f.');

      if (isCausedBy || isFawry) {
        fawryOrCauseFrames.push(trimmed);
      }

      const isFramework = FRAMEWORK_NOISE_PATTERNS.some((pat) => trimmed.includes(pat));
      if (!isFramework) {
        applicationFrames.push(trimmed);
      }
    }

    if (fawryOrCauseFrames.length > 0) {
      return fawryOrCauseFrames.slice(0, 6);
    }
    return applicationFrames.slice(0, 6);
  }

  /**
   * Extracts compact, privacy-sanitized high-signal context (root exception, com.fawry.* stack frames,
   * failed/slow HTTP hops, N+1 loops, and top error/trace lines) so LLM inference stays fast and sharp.
   */
  buildCompactTraceContext(trace: Trace, targetEntry?: LogEntry): string {
    const speed = this.config().speedProfile || 'turbo';
    const summary = extractTraceDiagnosticSummary(trace);
    const lines: string[] = [
      `Trace ID: ${trace.traceId}`,
      `Duration: ${trace.durationMs} ms`,
      `Service Hops: ${trace.serviceHops.join(' › ') || trace.services.join(', ')}`,
    ];

    if (summary.businessContext.length > 0) {
      const ctxPairs = summary.businessContext
        .slice(0, 4)
        .map((c) => `${c.key}=${this.sanitizer.sanitizeText(c.value)}`);
      lines.push(`Context IDs: ${ctxPairs.join(', ')}`);
    }

    // Failed or slow inter-service HTTP calls (max 2)
    const notableHttp = summary.httpCalls.filter((h) => h.isError || h.isSlow).slice(0, 2);
    if (notableHttp.length > 0) {
      lines.push('HTTP Hops:');
      for (const h of notableHttp) {
        const cleanPath = this.sanitizer.sanitizeText(h.path).slice(0, 100);
        lines.push(
          `- ${h.sourceService} -> ${h.targetService || 'downstream'}: ${h.method} ${cleanPath} => HTTP ${h.statusCode ?? 'ERR'}${h.durationMs ? ` (${h.durationMs}ms)` : ''}`
        );
      }
    }

    // N+1 bottlenecks (max 2)
    if (trace.n1Patterns.length > 0) {
      lines.push('N+1 Bottlenecks:');
      for (const p of trace.n1Patterns.slice(0, 2)) {
        const sig = this.sanitizer.sanitizeText(p.signature).slice(0, 120);
        lines.push(
          `- [${p.severity}] ${p.service} (${p.callType}): ${p.count}x '${sig}' (~${p.wastedDurationMs}ms, ${p.percentageOfTrace}%, L${p.lineNumbers.slice(0, 3).join(', L')})`
        );
      }
    }

    const formatCompactEntry = (entry: LogEntry, frameLimit: number): string => {
      const sanitized = this.sanitizer.sanitizeLogEntry(entry);
      const cleanMsg = sanitized.message.replace(/\s+/g, ' ').trim().slice(0, 220);
      let block = `- L${sanitized.lineNumber} [${sanitized.service}] ${sanitized.level}: ${cleanMsg}`;

      if (sanitized.rawLines && sanitized.rawLines.length > 1) {
        const cleaned = parseCleanStackTrace(sanitized.rawLines);
        const appFrames = cleaned.groups
          .filter((g) => g.isAppGroup)
          .flatMap((g) => g.frames.map((f) => f.raw.trim()))
          .slice(0, frameLimit);
        const chosenFrames =
          appFrames.length > 0
            ? appFrames
            : this.filterStackTrace(sanitized.rawLines.slice(1)).slice(0, frameLimit);

        if (cleaned.deepestCauseHeader && !cleanMsg.includes(cleaned.deepestCauseHeader)) {
          block += `\n  Root Exception: ${cleaned.deepestCauseHeader.slice(0, 200)}`;
        }
        if (chosenFrames.length > 0) {
          block += `\n  Stack Frames:\n    ${chosenFrames.join('\n    ')}`;
        }
      }
      return block;
    };

    if (targetEntry) {
      lines.push(
        `Target Event (L${targetEntry.lineNumber}${targetEntry.durationMs ? `, ${targetEntry.durationMs}ms` : ''}):`,
        formatCompactEntry(targetEntry, 5)
      );
      // Include primary root-cause error in trace if different from targetEntry
      const rootErr = trace.entries.find(
        (e) => e.id !== targetEntry.id && (e.level === 'ERROR' || e.level === 'FATAL')
      );
      if (rootErr) {
        lines.push('Correlated Trace Error:', formatCompactEntry(rootErr, 3));
      }
    } else {
      const errLimit = speed === 'turbo' ? 2 : 3;
      const errorEntries = trace.entries.filter(
        (e) => e.level === 'ERROR' || e.level === 'FATAL' || e.level === 'WARN'
      );
      if (errorEntries.length > 0) {
        lines.push('Errors & Warnings:');
        for (const e of errorEntries.slice(0, errLimit)) {
          lines.push(formatCompactEntry(e, speed === 'turbo' ? 4 : 5));
        }
      } else {
        lines.push('Errors: None');
      }

      const spikeLimit = speed === 'turbo' ? 2 : 3;
      const spikes = [...trace.waterfallSteps]
        .filter((s) => !s.isFoldedGroup && s.deltaMs > 20)
        .sort((a, b) => b.deltaMs - a.deltaMs)
        .slice(0, spikeLimit);
      if (spikes.length > 0) {
        lines.push('Top Latency Deltas:');
        for (const s of spikes) {
          const msg = this.sanitizer.sanitizeText(s.entry.message).replace(/\s+/g, ' ').trim().slice(0, 110);
          lines.push(`- +${s.deltaMs}ms L${s.entry.lineNumber} [${s.entry.service}]: ${msg}`);
        }
      }
    }

    return lines.join('\n');
  }

  /**
   * Builds privacy-sanitized context for a Sentry-style Grouped Issue cluster,
   * passing the grouped error summary, occurrence count, affected traces/threads/services,
   * and representative stack trace/context sanitized through LogSanitizerService.
   */
  buildCompactIssueGroupContext(issue: IssueGroup, trace?: Trace | null): string {
    const sanitizedRep = this.sanitizer.sanitizeLogEntry(issue.representativeEntry);
    const sanitizedException = this.sanitizer.sanitizeText(issue.exceptionType);
    const sanitizedNormalizedMsg = this.sanitizer.sanitizeText(issue.normalizedMessage);
    const sanitizedSampleMsg = this.sanitizer.sanitizeText(issue.sampleMessage).slice(0, 220);
    const sanitizedFrame = issue.topFrame
      ? this.sanitizer.sanitizeText(issue.topFrame)
      : issue.logger
      ? this.sanitizer.sanitizeText(issue.logger)
      : `${sanitizedRep.service} (L${sanitizedRep.lineNumber})`;

    const lines: string[] = [
      `Grouped Issue ID: ${issue.id}`,
      `Exception / Error Type: ${sanitizedException}`,
      `Normalized Error Summary: ${sanitizedNormalizedMsg}`,
      `Occurrence Count: ${issue.occurrences} occurrences across ${issue.traceIds.length} trace(s) and ${issue.services.length} service(s)`,
      `Affected Services: ${issue.services.join(', ')}`,
      `Affected Traces: ${issue.traceIds.slice(0, 6).join(', ')}`,
      `Top Frame / Origin: ${sanitizedFrame}`,
    ];

    if (issue.threadNames.length > 0) {
      lines.push(`Affected Threads: ${issue.threadNames.slice(0, 5).join(', ')}`);
    }
    if (issue.errorId) {
      lines.push(`Error ID / Code: ${this.sanitizer.sanitizeText(issue.errorId)}`);
    }
    if (issue.firstSeen || issue.lastSeen) {
      lines.push(`Time Range: ${issue.firstSeen || 'N/A'} -> ${issue.lastSeen || 'N/A'}`);
    }

    lines.push(
      `Representative Error Entry (L${sanitizedRep.lineNumber} in ${sanitizedRep.sourceFile || sanitizedRep.service}):`,
      `- [${sanitizedRep.service}] ${sanitizedRep.level}: ${sanitizedSampleMsg}`
    );

    if (sanitizedRep.rawLines && sanitizedRep.rawLines.length > 1) {
      const cleaned = parseCleanStackTrace(sanitizedRep.rawLines);
      const appFrames = cleaned.groups
        .filter((g) => g.isAppGroup)
        .flatMap((g) => g.frames.map((f) => f.raw.trim()))
        .slice(0, 6);
      const chosenFrames =
        appFrames.length > 0
          ? appFrames
          : this.filterStackTrace(sanitizedRep.rawLines.slice(1)).slice(0, 6);

      if (cleaned.deepestCauseHeader) {
        lines.push(`  Root Cause Header: ${cleaned.deepestCauseHeader.slice(0, 220)}`);
      }
      if (chosenFrames.length > 0) {
        lines.push(`  Representative Stack Trace:\n    ${chosenFrames.join('\n    ')}`);
      }
    }

    if (trace && trace.entries && trace.entries.length > 1) {
      const summary = extractTraceDiagnosticSummary(trace);
      if (summary.businessContext.length > 0) {
        const ctxPairs = summary.businessContext
          .slice(0, 4)
          .map((c) => `${c.key}=${this.sanitizer.sanitizeText(c.value)}`);
        lines.push(`Correlated Business Context: ${ctxPairs.join(', ')}`);
      }
    }

    return lines.join('\n');
  }

  /**
   * Builds the fast, concise 3-part diagnostic prompt (Problem -> Why It Happened -> How to Fix)
   * optimized for both local Ollama (qwen2.5-coder:1.5b) and Google Gemini.
   */
  buildDiagnosticPrompt(
    trace: Trace,
    targetEntry?: LogEntry,
    targetIssue?: IssueGroup
  ): { systemPrompt: string; userPrompt: string } {
    const lang = this.config().language;
    const issue = targetIssue ?? this.activeIssueGroup() ?? undefined;

    const languageInstruction =
      lang === 'ar'
        ? 'LANGUAGE: Write PROBLEM, WHY, and HOW_TO_FIX in concise, direct Arabic (المشكلة، السبب، الحل). Keep section headers (### TYPE, ### ORIGIN, ### PROBLEM, ### WHY, ### HOW_TO_FIX) and technical tokens (Class.method, com.fawry.*, SQL, HTTP status codes, endpoints, code) in English. Zero greetings or filler.'
        : 'LANGUAGE: Write in crisp, direct engineering English (under 140 words total). Zero greetings, zero hedging, zero filler.';

    const evidence = classifyDiagnosisFromEvidence(trace, { targetEntry, issue, lang });
    const evidenceBlock = `
Evidence scan (must align — never invent failures absent from context):
- Recommended TYPE: ${evidence.type} (confidence: ${evidence.confidence})
- Actionable issue: ${evidence.hasActionableIssue}
- Signals: ${evidence.signals.length ? evidence.signals.join(', ') : 'none'}
Rules for TYPE:
- NO_ISSUE: no ERROR/FATAL, no failed hop, no unhandled exception, no real defect — state clearly that no fix is needed.
- CODE: NPE/CCE/validation/business exceptions, N+1 loops, or com.fawry.* (app) stack frames causing failure.
- SERVER_CONFIG: connection refused/time-out, 502/503/504, pool/OOM/thread exhaustion, broker/network/infra only.
- MIXED: genuinely split or incomplete evidence — never guess when logs are clean.`;

    const systemPrompt = `You are a Principal Backend & Observability Engineer diagnosing a microservice trace.
Rules:
- Ground every sentence ONLY in the supplied log/trace lines. Never invent classes, endpoints, or errors not present in context.
- Be brief and specific. Cite exact service names, Class.method:line (prioritize com.fawry.*), HTTP status/codes, or SQL from context.
- Prioritize the simplest, safest, fastest fix first (1-3 steps).
${evidenceBlock}
- Output ONLY these delimited Markdown sections in exact order:

### TYPE [NO_ISSUE | CODE | SERVER_CONFIG | MIXED]
Pick exactly one token matching evidence (e.g. "### TYPE NO_ISSUE", "### TYPE CODE", "### TYPE SERVER_CONFIG", "### TYPE MIXED").

### ORIGIN
<ClassName.method:line | service-name | — healthy trace>

### PROBLEM
<1-2 short sentences. For NO_ISSUE: state no defect found in inspected logs.>

### WHY
<1-2 short sentences. For NO_ISSUE: confirm normal execution from cited evidence.>

### HOW_TO_FIX
1. <Step under 18 words — for NO_ISSUE use "No action required; continue monitoring.">
2. <Optional verification step>
(2-3 short steps max. Code fence <= 8 lines ONLY for CODE fixes with a concrete patch.)

${languageInstruction}`;

    if (issue) {
      const issueContext = this.buildCompactIssueGroupContext(issue, trace);
      const userPrompt = `${issueContext}\n\nDiagnose this recurring grouped issue (${issue.occurrences} occurrences across ${issue.traceIds.length} traces) directly using TYPE, ORIGIN, PROBLEM, WHY, HOW_TO_FIX.`;
      return { systemPrompt, userPrompt };
    }

    const compactContext = this.buildCompactTraceContext(trace, targetEntry);
    const userPrompt = targetEntry
      ? `${compactContext}\n\nDiagnose Line L${targetEntry.lineNumber} directly using TYPE, ORIGIN, PROBLEM, WHY, HOW_TO_FIX.`
      : `${compactContext}\n\nDiagnose this trace directly using TYPE, ORIGIN, PROBLEM, WHY, HOW_TO_FIX.`;

    return { systemPrompt, userPrompt };
  }

  // Prompt generator for JSON schema diagnostics
  buildJsonDiagnosticPrompt(trace: Trace): { systemPrompt: string; userPrompt: string } {
    const base = this.buildDiagnosticPrompt(trace);
    const systemPrompt = `You are a Principal Site Reliability Engineer & Observability Expert.
Analyze the provided sanitized trace metrics and return a JSON object adhering to this Strict JSON Schema to return:
{
  "type": "NO_ISSUE" | "CODE" | "SERVER_CONFIG" | "MIXED",
  "origin": "string",
  "problem": "string",
  "rootCause": "string",
  "steps": ["string"],
  "severity": "critical" | "warning" | "healthy",
  "tldr": "string",
  "failingService": "string",
  "codeOrigin": "string",
  "errorOrBottleneckType": "string",
  "rootCauseSteps": ["string"],
  "fixExplanation": "string",
  "fixCode": "string"
}`;
    return { systemPrompt, userPrompt: base.userPrompt };
  }

  /**
   * Performs structured AI diagnosis for a specific trace (or targeted entry / grouped issue) and populates session cache.
   */
  async diagnoseTrace(
    trace: Trace,
    force = false,
    targetLang?: AiExplanationLang,
    targetEntry?: LogEntry,
    targetIssue?: IssueGroup
  ): Promise<TraceDiagnosis> {
    if (targetLang && targetLang !== this.config().language) {
      this.config.update((c) => ({ ...c, language: targetLang }));
    }
    const currentLang = this.config().language;
    const issue = targetIssue ?? this.activeIssueGroup() ?? undefined;
    const cacheKey = issue
      ? `issue:${issue.id}:${currentLang}`
      : targetEntry
      ? `${trace.traceId}:entry:${targetEntry.id}:${currentLang}`
      : `${trace.traceId}:${currentLang}`;

    this.activeTrace.set(trace);
    this.activeTraceId.set(trace.traceId);
    if (targetEntry !== undefined) {
      this.activeEntry.set(targetEntry);
    }
    this.error.set(null);
    this.isStreaming.set(true);
    this.streamingText.set('');

    // Cancel any ongoing stream
    this.cancelStreaming();
    this.abortController = new AbortController();

    const cfg = this.config();
    const { systemPrompt, userPrompt } = this.buildDiagnosticPrompt(trace, targetEntry, issue);

    try {
      if (cfg.provider === 'ollama') {
        await this.streamOllamaChat(cfg, systemPrompt, userPrompt, trace, targetEntry);
      } else if (cfg.provider === 'gemini') {
        await this.streamGeminiChat(cfg, systemPrompt, userPrompt, trace, targetEntry);
      } else {
        await this.streamOpenAiChat(cfg, systemPrompt, userPrompt, trace, targetEntry);
      }

      const raw = this.streamingText();
      const diagnosis = this.parseIncrementalSections(raw, trace, false, targetEntry, issue, currentLang);

      // Save into cache signal per traceId:lang and traceId
      this.diagnosesCache.update((m) => {
        const updated = new Map(m);
        updated.set(cacheKey, diagnosis);
        if (issue) {
          updated.set(`issue:${issue.id}`, diagnosis);
        } else if (!targetEntry) {
          updated.set(trace.traceId, diagnosis);
        } else {
          updated.set(`${trace.traceId}:entry:${targetEntry.id}`, diagnosis);
        }
        return updated;
      });

      this.currentDiagnosis.set(diagnosis);
      return diagnosis;
    } catch (err: unknown) {
      if (this.abortController?.signal?.aborted) {
        throw new Error('Analysis cancelled');
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.error.set(msg);

      // Even on stream error, produce a fallback diagnosis from trace data if possible
      const fallback = this.parseIncrementalSections('', trace, false, targetEntry, issue, currentLang);
      this.currentDiagnosis.set(fallback);
      return fallback;
    } finally {
      this.isStreaming.set(false);
      this.abortController = null;
    }
  }

  /**
   * Incremental parser that parses streaming chunks or full markdown into 4 color-coded diagnostic blocks.
   */
  parseIncrementalSections(
    raw: string,
    trace: Trace,
    isStreaming: boolean,
    targetEntry?: LogEntry,
    targetIssue?: IssueGroup,
    lang: AiExplanationLang = 'en'
  ): TraceDiagnosis {
    const issue = targetIssue ?? this.activeIssueGroup() ?? undefined;
    const evidence = classifyDiagnosisFromEvidence(trace, { targetEntry, issue, lang });
    const isTargetError =
      !!issue || targetEntry?.level === 'ERROR' || targetEntry?.level === 'FATAL';
    const isTargetWarn = targetEntry?.level === 'WARN';

    const hasCritical =
      isTargetError ||
      (!targetEntry && (
        trace.hasN1 ||
        trace.criticalCount > 0 ||
        trace.entries.some((e) => e.level === 'ERROR' || e.level === 'FATAL')
      ));
    const hasWarning =
      isTargetWarn ||
      (targetEntry?.durationMs !== undefined && targetEntry.durationMs > 100) ||
      (!targetEntry && (trace.warningCount > 0 || trace.durationMs > 100));

    let severity: 'critical' | 'warning' | 'healthy' = hasCritical
      ? 'critical'
      : hasWarning
      ? 'warning'
      : 'healthy';

    const n1 = trace.n1Patterns[0];
    const errorEntry = trace.entries.find((e) => e.level === 'ERROR' || e.level === 'FATAL');
    const defaultService =
      (issue && issue.services.length > 0 ? issue.services.join(', ') : '') ||
      targetEntry?.service ||
      n1?.service ||
      errorEntry?.service ||
      trace.services[trace.services.length - 1] ||
      'microservice';
    const defaultOrigin = issue
      ? issue.topFrame ||
        issue.logger ||
        (issue.representativeEntry.sourceFile
          ? `${issue.representativeEntry.sourceFile}:L${issue.representativeEntry.lineNumber}`
          : `${defaultService} (Line L${issue.representativeEntry.lineNumber})`)
      : targetEntry
      ? (targetEntry.sourceFile ? `${targetEntry.sourceFile}:L${targetEntry.lineNumber}` : `${defaultService} (Line L${targetEntry.lineNumber})`)
      : (n1
      ? `${defaultService} (Lines L${n1.lineNumbers.slice(0, 3).join(', L')})`
      : errorEntry
      ? `${defaultService} (Line L${errorEntry.lineNumber})`
      : `${defaultService} endpoint`);
    const defaultTrigger = issue
      ? `${issue.exceptionType} (${issue.occurrences}x occurrences · ${issue.traceIds.length} ${
          issue.traceIds.length === 1 ? 'trace' : 'traces'
        }): ${this.sanitizer.sanitizeText(issue.normalizedMessage || issue.sampleMessage).slice(0, 110)}`
      : targetEntry
      ? `Line L${targetEntry.lineNumber} [${targetEntry.level}]: ${targetEntry.message.slice(0, 100)}`
      : (n1
      ? `N+1 Loop: ${n1.count}x repeated calls (~${n1.wastedDurationMs}ms · ${n1.signature})`
      : errorEntry
      ? errorEntry.message.slice(0, 100)
      : `Execution Latency (${trace.durationMs}ms)`);

    // Detect if this is likely SERVER_CONFIG from trace logs
    const textToCheck = targetEntry
      ? (targetEntry.message + ' ' + (targetEntry.rawLines?.join(' ') || '') + ' ' + (raw || '')).toLowerCase()
      : (trace.entries.map((e) => e.message).join(' ') + ' ' + (raw || '')).toLowerCase();
    const isServerConfigPattern =
      textToCheck.includes('connection refused') ||
      textToCheck.includes('sockettimeout') ||
      textToCheck.includes('connectexception') ||
      textToCheck.includes('connection timed out') ||
      textToCheck.includes('hikaripool') ||
      textToCheck.includes('connection is not available') ||
      textToCheck.includes('outofmemory') ||
      textToCheck.includes('gateway timeout') ||
      textToCheck.includes('504 gateway') ||
      textToCheck.includes('502 bad gateway') ||
      textToCheck.includes('503 service unavailable') ||
      textToCheck.includes('sslhandshake') ||
      textToCheck.includes('cors policy');

    let type: DiagnosisType = evidence.type;
    let origin = defaultOrigin;
    let problem = '';
    let rootCause = '';
    let steps: string[] = [];

    let tldr = '';
    let codeOrigin = defaultOrigin;
    let failingService = defaultService;
    let errorOrBottleneckType = defaultTrigger;
    let rootCauseSteps: string[] = [];
    let fixExplanation = '';
    let fixCode = '';
    let activeSection: TraceDiagnosis['activeSection'] = 'type';

    const defaultProblem = isStreaming
      ? 'Inspecting trace events, exceptions, and service hops...'
      : issue
      ? `Recurring ${issue.exceptionType} (${issue.occurrences}x occurrences across ${issue.traceIds.length} ${
          issue.traceIds.length === 1 ? 'trace' : 'traces'
        } in ${defaultService}): ${this.sanitizer.sanitizeText(issue.normalizedMessage || issue.sampleMessage).slice(0, 140)}`
      : targetEntry
      ? `${targetEntry.level} in ${targetEntry.service} (Line L${targetEntry.lineNumber}): ${targetEntry.message.slice(0, 140)}`
      : n1
      ? `N+1 query bottleneck in ${defaultService} (${defaultOrigin}): ${n1.count} repeated ${n1.callType} calls wasted ~${n1.wastedDurationMs}ms.`
      : errorEntry
      ? `Failure in ${defaultService} (Line L${errorEntry.lineNumber}): ${errorEntry.message.slice(0, 140)}`
      : `Trace ${trace.traceId} took ${trace.durationMs}ms across ${trace.serviceHops.join(' › ') || defaultService}.`;

    const defaultRootCause = isStreaming
      ? 'Analyzing execution sequence and telemetry...'
      : issue
      ? `Grouped issue ${issue.id} (${issue.exceptionType}) triggered ${issue.occurrences} times at ${defaultOrigin}: ${this.sanitizer.sanitizeText(issue.sampleMessage).slice(0, 160)}`
      : targetEntry
      ? (isTargetError
        ? `Error exception raised on Line L${targetEntry.lineNumber} in ${targetEntry.service}: ${targetEntry.message}`
        : isTargetWarn
        ? `Warning condition logged at Line L${targetEntry.lineNumber} in ${targetEntry.service}: ${targetEntry.message}`
        : (targetEntry.durationMs !== undefined && targetEntry.durationMs > 100)
        ? `Latency spike (+${targetEntry.durationMs}ms) encountered at Line L${targetEntry.lineNumber} in ${targetEntry.service}.`
        : `Execution event on Line L${targetEntry.lineNumber} in ${targetEntry.service}: ${targetEntry.message}`)
      : (n1
      ? `N+1 bottleneck detected in ${defaultService} executing ${n1.count} queries (~${n1.wastedDurationMs}ms wasted).`
      : isServerConfigPattern
      ? `Infrastructure or server configuration bottleneck in ${defaultService} causing timeout or connection failure.`
      : errorEntry
      ? `${defaultService} encountered exception at line ${errorEntry.lineNumber}: ${errorEntry.message.slice(0, 120)}`
      : `Thread completed across ${trace.services.length} services in ${trace.durationMs}ms.`);

    const defaultSteps = targetEntry
      ? (isTargetError
        ? [
            `Inspect method origin at Line L${targetEntry.lineNumber} and check argument bounds or nullability.`,
            `Wrap external operation in defensive error handling or fallback circuit.`,
            `Add regression test replicating payload for Line L${targetEntry.lineNumber}.`,
          ]
        : isTargetWarn
        ? [
            `Investigate warning threshold or degraded resource at Line L${targetEntry.lineNumber}.`,
            `Tune pool or timeout configuration for ${defaultService}.`,
            `Ensure downstream call retry policy prevents cascading failures.`,
          ]
        : (targetEntry.durationMs !== undefined && targetEntry.durationMs > 100)
        ? [
            `Profile database or network latency on Line L${targetEntry.lineNumber}.`,
            `Apply caching (Redis/Caffeine) or batch retrieval for repeated calls.`,
            `Offload synchronous blocking workload to asynchronous executor.`,
          ]
        : [
            `Verify event processing logic on Line L${targetEntry.lineNumber}.`,
            `Ensure proper structured logging attributes are present.`,
          ])
      : (n1
      ? [
          'Batch queries using JOIN FETCH or @BatchSize in the repository.',
          'Ensure related entities are loaded in 1 database round-trip.',
          'Verify query count does not exceed 1 in integration tests.',
        ]
      : isServerConfigPattern
      ? [
          'Check target service connectivity and firewall/proxy rules.',
          'Inspect connection pool capacity and increase pool size if exhausted.',
          'Verify gateway and client timeout threshold configurations.',
        ]
      : [
          'Inspect the origin method and ensure null checks or defensive guards.',
          'Handle edge cases cleanly to avoid throwing unhandled exceptions.',
          'Add regression test covering this specific execution path.',
        ]);

    if (!raw || !raw.trim()) {
      if (!evidence.hasActionableIssue && !isStreaming) {
        return {
          traceId: trace.traceId,
          type: 'NO_ISSUE',
          origin: evidence.origin,
          problem: evidence.problemSummary,
          rootCause: evidence.whySummary,
          steps: evidence.steps,
          severity: 'healthy',
          tldr: evidence.whySummary,
          failingService: defaultService,
          codeOrigin: evidence.origin,
          errorOrBottleneckType:
            lang === 'ar' ? 'لا توجد مشكلة — تنفيذ سليم' : 'No issue — healthy execution',
          rootCauseSteps: evidence.steps,
          fixExplanation: evidence.steps.join(' '),
          fixCode: '',
          activeSection: isStreaming ? 'type' : 'none',
          isLiveStreaming: isStreaming,
          timestamp: Date.now(),
          rawResponse: raw,
        };
      }

      problem = evidence.problemSummary || defaultProblem;
      tldr = evidence.whySummary || defaultRootCause;
      rootCause = evidence.whySummary || defaultRootCause;
      steps = evidence.steps.length > 0 ? evidence.steps : defaultSteps;
      rootCauseSteps = steps;
      type = evidence.type;
      severity = evidence.severity;
      origin = evidence.origin || origin;
      codeOrigin = origin;
      return {
        traceId: trace.traceId,
        type,
        origin,
        problem,
        rootCause,
        steps,
        severity,
        tldr,
        failingService,
        codeOrigin,
        errorOrBottleneckType,
        rootCauseSteps,
        fixExplanation: isStreaming ? 'Generating patch guidance...' : steps.join(' '),
        fixCode: '',
        activeSection: isStreaming ? 'type' : 'none',
        isLiveStreaming: isStreaming,
        timestamp: Date.now(),
        rawResponse: raw,
      };
    }

    // Gracefully parse JSON if model returned structured JSON
    const jsonMatch = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
    const candidateJson = (jsonMatch ? jsonMatch[1] : raw).trim();
    if (candidateJson.startsWith('{') && candidateJson.endsWith('}')) {
      try {
        const parsed = JSON.parse(candidateJson);
        const parsedType = parseAiTypeToken(String(parsed.type || '')) ?? evidence.type;
        const resolvedType = reconcileDiagnosisType(evidence, parsedType);
        const resolvedOrigin = parsed.origin || parsed.codeOrigin || defaultOrigin;
        const resolvedRootCause = parsed.why || parsed.rootCause || parsed.tldr || defaultRootCause;
        const resolvedProblem =
          parsed.problem ||
          (parsed.errorOrBottleneckType
            ? `${parsed.errorOrBottleneckType} in ${parsed.failingService || defaultService} (${resolvedOrigin}).`
            : defaultProblem);
        const resolvedSteps = Array.isArray(parsed.steps) && parsed.steps.length > 0
          ? parsed.steps
          : Array.isArray(parsed.rootCauseSteps) && parsed.rootCauseSteps.length > 0
          ? parsed.rootCauseSteps
          : defaultSteps;

        const finalType = reconcileDiagnosisType(evidence, resolvedType);
        const finalSeverity =
          finalType === 'NO_ISSUE'
            ? 'healthy'
            : ((parsed.severity || severity).toLowerCase() as 'critical' | 'warning' | 'healthy');
        return {
          traceId: trace.traceId,
          type: finalType,
          origin: resolvedOrigin,
          problem: resolvedProblem,
          rootCause: resolvedRootCause,
          steps: resolvedSteps,
          severity: finalSeverity,
          tldr: resolvedRootCause,
          failingService: parsed.failingService || defaultService,
          codeOrigin: resolvedOrigin,
          errorOrBottleneckType: parsed.errorOrBottleneckType || defaultTrigger,
          rootCauseSteps: resolvedSteps,
          fixExplanation: parsed.fixExplanation || resolvedSteps.join(' '),
          fixCode: finalType === 'NO_ISSUE' ? '' : parsed.fixCode || '',
          rawResponse: raw,
          timestamp: Date.now(),
          activeSection: 'none',
          isLiveStreaming: false,
        };
      } catch {
        // Continue with delimited parsing
      }
    }

    // Position-sorted delimited section parser supporting both the 3-Part format
    // (TYPE, ORIGIN, PROBLEM / المشكلة, WHY / السبب, HOW_TO_FIX / الحل) and legacy headers
    const headerRegex =
      /###\s*(?:\d+\.?\s*)?(TYPE|ORIGIN|PROBLEM|المشكلة|WHY_IT_HAPPENED|WHY|ROOT_CAUSE|السبب(?:\s+الجذري)?|HOW_TO_FIX|STEPS|SOLUTION|الحل|VERDICT|TRIGGER|ANALYSIS|FIX)\b[ \t:：\-]*/gi;
    const foundSections: {
      canonical: NonNullable<TraceDiagnosis['activeSection']>;
      start: number;
      bodyStart: number;
    }[] = [];

    let hdrMatch: RegExpExecArray | null;
    while ((hdrMatch = headerRegex.exec(raw)) !== null) {
      const token = hdrMatch[1].toUpperCase();
      let canonical: NonNullable<TraceDiagnosis['activeSection']> = 'type';
      if (token === 'TYPE') canonical = 'type';
      else if (token === 'ORIGIN') canonical = 'origin';
      else if (token === 'PROBLEM' || token === 'المشكلة') canonical = 'problem';
      else if (
        token === 'WHY' ||
        token === 'WHY_IT_HAPPENED' ||
        token === 'ROOT_CAUSE' ||
        token.startsWith('السبب')
      ) {
        canonical = 'why';
      } else if (
        token === 'HOW_TO_FIX' ||
        token === 'STEPS' ||
        token === 'SOLUTION' ||
        token === 'الحل'
      ) {
        canonical = 'how_to_fix';
      } else if (token === 'VERDICT') canonical = 'verdict';
      else if (token === 'TRIGGER') canonical = 'trigger';
      else if (token === 'ANALYSIS') canonical = 'analysis';
      else if (token === 'FIX') canonical = 'fix';

      foundSections.push({
        canonical,
        start: hdrMatch.index,
        bodyStart: hdrMatch.index + hdrMatch[0].length,
      });
    }

    const sectionBodies = new Map<string, string>();
    for (let i = 0; i < foundSections.length; i++) {
      const cur = foundSections[i];
      const end = i + 1 < foundSections.length ? foundSections[i + 1].start : raw.length;
      const body = raw.substring(cur.bodyStart, end).trim();
      sectionBodies.set(cur.canonical, body);
    }

    if (foundSections.length > 0) {
      activeSection = foundSections[foundSections.length - 1].canonical;
    }

    // 1. TYPE
    if (sectionBodies.has('type')) {
      const typeSec = sectionBodies.get('type')!;
      const parsedType = parseAiTypeToken(typeSec);
      if (parsedType) {
        type = reconcileDiagnosisType(evidence, parsedType);
      }
    }

    // 2. ORIGIN
    if (sectionBodies.has('origin')) {
      const sec = sectionBodies.get('origin')!;
      const firstLine = sec.split('\n')[0]?.replace(/^\[|\]$/g, '').trim();
      if (firstLine) {
        if (firstLine.includes('|')) {
          const parts = firstLine.split('|').map((s) => s.trim());
          if (parts[0]) {
            origin = parts[0];
            codeOrigin = parts[0];
          }
          if (parts[1]) failingService = parts[1];
        } else {
          origin = firstLine;
          codeOrigin = firstLine;
        }
      }
    }

    // 3. PROBLEM (المشكلة)
    if (sectionBodies.has('problem')) {
      const sec = sectionBodies.get('problem')!;
      if (sec) {
        problem = sec;
      }
    }

    // 4. WHY / ROOT_CAUSE (السبب)
    if (sectionBodies.has('why')) {
      const sec = sectionBodies.get('why')!;
      if (sec) {
        rootCause = sec;
        tldr = sec;
      }
    } else if (sectionBodies.has('verdict')) {
      const sec = sectionBodies.get('verdict')!;
      const tagMatch = sec.match(/\[(CRITICAL|WARNING|HEALTHY)\]/i);
      if (tagMatch) {
        severity = tagMatch[1].toLowerCase() as 'critical' | 'warning' | 'healthy';
      }
      const cleanTldr = sec.replace(/\[(CRITICAL|WARNING|HEALTHY)\]/i, '').trim();
      if (cleanTldr) {
        rootCause = cleanTldr;
        tldr = cleanTldr;
      }
    }

    // 5. Legacy TRIGGER
    if (sectionBodies.has('trigger')) {
      const sec = sectionBodies.get('trigger')!;
      if (sec) {
        errorOrBottleneckType = sec.split('\n')[0].trim();
      }
    }

    // Helper to extract code block + clean step bullets from HOW_TO_FIX / STEPS / ANALYSIS
    const parseStepsAndOptionalCode = (sec: string): void => {
      if (!sec) return;
      let textWithoutCode = sec;
      const closedFence = sec.match(/```(?:[a-zA-Z0-9_\-#+]*)?\n?([\s\S]*?)```/);
      if (closedFence) {
        if (closedFence[1].trim()) {
          fixCode = closedFence[1].trim();
        }
        textWithoutCode = (
          sec.slice(0, closedFence.index) +
          '\n' +
          sec.slice((closedFence.index ?? 0) + closedFence[0].length)
        ).trim();
      } else {
        const openFenceIdx = sec.indexOf('```');
        if (openFenceIdx >= 0) {
          textWithoutCode = sec.slice(0, openFenceIdx).trim();
          fixCode = sec
            .slice(openFenceIdx)
            .replace(/^```[a-zA-Z0-9_\-#+]*\s*/, '')
            .trim();
          if (isStreaming) {
            activeSection = 'fix';
          }
        }
      }

      const lines = textWithoutCode
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      const parsedSteps: string[] = [];
      for (const line of lines) {
        const clean = line.replace(/^(?:[-*•]|\d+[.)])\s*/, '').trim();
        if (clean && !clean.startsWith('###')) {
          parsedSteps.push(clean);
        }
      }
      if (parsedSteps.length > 0) {
        steps = parsedSteps;
        rootCauseSteps = parsedSteps;
      }
    };

    // 6. HOW_TO_FIX / STEPS (الحل)
    if (sectionBodies.has('how_to_fix')) {
      parseStepsAndOptionalCode(sectionBodies.get('how_to_fix')!);
    } else if (sectionBodies.has('analysis')) {
      parseStepsAndOptionalCode(sectionBodies.get('analysis')!);
    }

    // 7. Separate FIX section (backward compatibility)
    if (sectionBodies.has('fix')) {
      const sec = sectionBodies.get('fix')!;
      if (sec) {
        const codeMatch = sec.match(/```(?:[a-zA-Z0-9_\-#+]*)?\s*([\s\S]*?)```/);
        if (codeMatch) {
          fixCode = codeMatch[1].trim();
          fixExplanation = sec.substring(0, codeMatch.index).trim();
        } else {
          const backtickIdx = sec.indexOf('```');
          if (backtickIdx >= 0) {
            fixExplanation = sec.substring(0, backtickIdx).trim();
            fixCode = sec
              .substring(backtickIdx)
              .replace(/```(?:[a-zA-Z0-9_\-#+]*)?/, '')
              .trim();
          } else {
            fixExplanation = sec;
          }
        }
      }
    }

    if (!problem) {
      problem =
        origin && origin !== defaultOrigin
          ? `${errorOrBottleneckType} in ${failingService} (${origin}).`
          : defaultProblem;
    }
    if (!rootCause) {
      rootCause = defaultRootCause;
      tldr = defaultRootCause;
    }
    if (steps.length === 0) {
      steps = defaultSteps;
      rootCauseSteps = defaultSteps;
    }
    if (!fixExplanation) {
      fixExplanation = steps.join(' ');
    }

    type = reconcileDiagnosisType(evidence, type);
    if (type === 'NO_ISSUE') {
      severity = 'healthy';
      fixCode = '';
      if (steps.length === 0) {
        steps = evidence.steps;
        rootCauseSteps = evidence.steps;
      }
    }

    return {
      traceId: trace.traceId,
      type,
      origin,
      problem,
      rootCause,
      steps,
      severity,
      tldr: rootCause,
      failingService,
      codeOrigin: origin,
      errorOrBottleneckType,
      rootCauseSteps: steps,
      fixExplanation,
      fixCode,
      rawResponse: raw,
      timestamp: Date.now(),
      activeSection: isStreaming ? activeSection : 'none',
      isLiveStreaming: isStreaming,
    };
  }

  parseDiagnosisResponse(raw: string, trace: Trace): TraceDiagnosis {
    return this.parseIncrementalSections(raw, trace, false);
  }

  /**
   * Automatically styles technical tokens inside text as crisp inline monospace pills:
   * class/method names, SQL keywords/tables, HTTP status codes, and latency durations.
   */
  highlightTechnicalTokens(text: string): string {
    if (!text) return '';

    // 1. Escape HTML
    let escaped = text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');

    // 2. Handle backticks `code` if present
    escaped = escaped.replace(
      /`([^`]+)`/g,
      '<span dir="ltr" class="px-1.5 py-0.5 rounded bg-[var(--bg-hover)] border border-[var(--border-default)] text-[var(--color-primary)] font-mono text-[11px] inline-block font-medium select-text">$1</span>'
    );

    // 3. Match technical tokens
    const tokenRegex =
      /(?:(?:\b[A-Z][a-zA-Z0-9_]*\.[a-zA-Z0-9_]+(?::\d+)?(?:\(\))?)|(?:\bHTTP\s+[1-5][0-9]{2}\b)|(?:\b[1-5][0-9]{2}\s+(?:OK|Not Found|Internal Server Error|Bad Request|Unauthorized|Gateway Timeout)\b)|(?:[+\-~]\d+(?:\.\d+)?\s*(?:ms|s)\b)|(?:\b\d+(?:\.\d+)?\s*(?:ms|s)\b)|(?:@[A-Z][a-zA-Z0-9_]+)|(?:\/(?:api|actuator|v[1-9]|orders|inventory|auth|branches|health)[a-zA-Z0-9_/\-]*))/g;

    return escaped.replace(tokenRegex, (match) => {
      return `<span dir="ltr" class="px-1.5 py-0.5 rounded bg-[var(--bg-hover)] border border-[var(--border-default)] text-[var(--color-primary)] font-mono text-[11px] inline-block font-medium select-text">${match}</span>`;
    });
  }

  /**
   * Formats Markdown chat / channel-draft prose cleanly (fenced code blocks, headings, bold labels,
   * and inline technical token pills) without exposing raw backtick fences or asterisks.
   */
  formatStructuredMarkdown(text: string): string {
    if (!text) return '';

    const segments = text.split(/(```[\s\S]*?```)/g);
    return segments
      .map((seg) => {
        if (seg.startsWith('```') && seg.endsWith('```')) {
          const code = seg
            .replace(/^```[a-zA-Z0-9_\-#+]*\n?/, '')
            .replace(/```$/, '')
            .trim()
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
          return `<pre dir="ltr" class="ai-md-code-block"><code>${code}</code></pre>`;
        }
        let html = this.highlightTechnicalTokens(seg);
        html = html.replace(/^###\s+(.+)$/gm, '<strong class="ai-md-heading">$1</strong>');
        html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
        return html;
      })
      .join('');
  }

  /**
   * Legacy method support for backward compatibility with trace-explorer drawer if needed
   */
  async explainTrace(trace: Trace, forceRefresh = false): Promise<void> {
    this.openDiagnosisModal(trace, forceRefresh);
  }

  extractActionableFix(fullText: string): string {
    if (!fullText) return '';
    const codeBlockMatch = fullText.match(/```(?:[a-zA-Z0-9_-]+)?\s*([\s\S]*?)```/);
    if (codeBlockMatch && codeBlockMatch[1].trim()) {
      return codeBlockMatch[1].trim();
    }
    return fullText;
  }

  /**
   * Streams chat completions from Ollama via POST /api/chat with NDJSON.
   */
  private async streamOllamaChat(
    cfg: AiConfig,
    systemPrompt: string,
    userPrompt: string,
    trace: Trace,
    targetEntry?: LogEntry
  ): Promise<void> {
    const baseUrl = cfg.ollamaBaseUrl.replace(/\/+$/, '');
    const chatUrl = `${baseUrl}/api/chat`;

    // Configure compact context & output caps based on speed profile
    const profile = cfg.speedProfile || 'turbo';
    let numCtx = 1024;
    let numPredict = 200;
    let topK = 20;
    let topP = 0.85;

    if (profile === 'balanced') {
      numCtx = 1536;
      numPredict = 260;
      topK = 25;
      topP = 0.85;
    } else if (profile === 'deep') {
      numCtx = 2048;
      numPredict = 360;
      topK = 30;
      topP = 0.9;
    }

    const options: Record<string, any> = {
      num_ctx: numCtx,
      num_predict: numPredict,
      temperature: 0.2,
      top_k: topK,
      top_p: topP,
      repeat_penalty: 1.1,
    };

    // Pin CPU threads (4 recommended on Intel Hybrid CPUs to avoid E-core stalls)
    if (cfg.numThread && cfg.numThread > 0) {
      options['num_thread'] = cfg.numThread;
    }

    const payload = {
      model: cfg.ollamaModel || 'qwen2.5-coder:1.5b',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      stream: true,
      keep_alive: cfg.keepAlive || '30m',
      options,
    };

    // Telemetry initialization
    const startTime = performance.now();
    let tokenCount = 0;
    this.streamingDurationSec.set(0);
    this.streamingTokensCount.set(0);
    this.streamingTokensPerSec.set(0);

    let response: Response;
    try {
      response = await fetch(chatUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/x-ndjson, text/event-stream, */*',
        },
        body: JSON.stringify(payload),
        signal: this.abortController?.signal,
      });
    } catch (err: unknown) {
      throw new Error(
        `Failed to connect to Ollama at ${chatUrl}. Verify Ollama is running ('ollama run ${cfg.ollamaModel || 'qwen2.5-coder:1.5b'}') and permits CORS with OLLAMA_ORIGINS="*".`
      );
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(`Ollama Error (${response.status}): ${errText || response.statusText}`);
    }

    if (!response.body) {
      throw new Error('No response body received from Ollama stream.');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        try {
          const parsed = JSON.parse(trimmed);
          if (parsed.message?.content) {
            tokenCount++;
            const elapsed = (performance.now() - startTime) / 1000;
            this.streamingDurationSec.set(Number(elapsed.toFixed(1)));
            this.streamingTokensCount.set(tokenCount);
            if (elapsed > 0.2) {
              this.streamingTokensPerSec.set(Math.round(tokenCount / elapsed));
            }

            this.streamingText.update((curr) => curr + parsed.message.content);
            const incremental = this.parseIncrementalSections(
              this.streamingText(),
              trace,
              true,
              targetEntry
            );
            this.currentDiagnosis.set(incremental);
          }
          if (parsed.done) {
            const totalElapsed = (performance.now() - startTime) / 1000;
            this.streamingDurationSec.set(Number(totalElapsed.toFixed(1)));
            return;
          }
        } catch {
          // ignore chunk parse errors
        }
      }
    }

    if (buffer.trim()) {
      try {
        const parsed = JSON.parse(buffer.trim());
        if (parsed.message?.content) {
          tokenCount++;
          const elapsed = (performance.now() - startTime) / 1000;
          this.streamingDurationSec.set(Number(elapsed.toFixed(1)));
          this.streamingTokensCount.set(tokenCount);

          this.streamingText.update((curr) => curr + parsed.message.content);
          const incremental = this.parseIncrementalSections(
            this.streamingText(),
            trace,
            true,
            targetEntry
          );
          this.currentDiagnosis.set(incremental);
        }
      } catch {
        // ignore
      }
    }
  }

  /**
   * Streams chat completions from Google Gemini API (v1beta) using Server-Sent Events (?alt=sse).
   * Supports gemini-3.8-flash, gemini-3.5-flash-lite, gemini-3.1-pro-preview and custom proxy endpoints.
   */
  private async streamGeminiChat(
    cfg: AiConfig,
    systemPrompt: string,
    userPrompt: string,
    trace: Trace,
    targetEntry?: LogEntry
  ): Promise<void> {
    const rawUrl = cfg.geminiBaseUrl || 'https://generativelanguage.googleapis.com/v1beta';
    const rawKey = cfg.geminiApiKey || cfg.openaiApiKey || '';
    const rawModel =
      cfg.geminiModel || (cfg.openaiModel.startsWith('gemini') ? cfg.openaiModel : 'gemini-3.8-flash');

    const { normalizedBaseUrl, normalizedModel, extractedKey } = normalizeGeminiConfig(
      rawUrl,
      rawModel,
      rawKey
    );

    if (!extractedKey) {
      throw new Error(
        'Google Gemini API key is missing. Please open AI Settings and enter your Gemini API Key from aistudio.google.com.'
      );
    }

    const streamUrl = `${normalizedBaseUrl}/models/${normalizedModel}:streamGenerateContent?alt=sse&key=${encodeURIComponent(
      extractedKey
    )}`;

    const profile = cfg.speedProfile || 'turbo';
    const maxOutputTokens = profile === 'turbo' ? 320 : profile === 'balanced' ? 420 : 560;

    const payload = {
      systemInstruction: {
        parts: [{ text: systemPrompt }],
      },
      contents: [
        {
          role: 'user',
          parts: [{ text: userPrompt }],
        },
      ],
      generationConfig: {
        temperature: 0.2,
        topP: 0.85,
        topK: 20,
        maxOutputTokens,
      },
    };

    const startTime = performance.now();
    let tokenCount = 0;
    this.streamingDurationSec.set(0);
    this.streamingTokensCount.set(0);
    this.streamingTokensPerSec.set(0);

    let response: Response;
    try {
      response = await fetch(streamUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': extractedKey,
        },
        body: JSON.stringify(payload),
        signal: this.abortController?.signal,
      });
    } catch (err: unknown) {
      throw new Error(
        `Failed to reach Gemini API at ${normalizedBaseUrl}. Check your internet connection or endpoint URL.`
      );
    }

    if (!response.ok) {
      let errDetails = '';
      try {
        const errJson = await response.json();
        errDetails = errJson.error?.message || errJson.message || JSON.stringify(errJson);
      } catch {
        errDetails = await response.text().catch(() => response.statusText);
      }
      throw new Error(`Gemini API Error (${response.status}): ${errDetails}`);
    }

    if (!response.body) {
      throw new Error('No response body received from Gemini stream.');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:')) continue;

        const dataStr = trimmed.replace(/^data:\s*/, '').trim();
        if (!dataStr || dataStr === '[DONE]') continue;

        try {
          const parsed = JSON.parse(dataStr);
          const parts = parsed.candidates?.[0]?.content?.parts;
          if (Array.isArray(parts)) {
            for (const part of parts) {
              if (part.text) {
                tokenCount += Math.max(1, Math.round(part.text.length / 4));
                const elapsed = (performance.now() - startTime) / 1000;
                this.streamingDurationSec.set(Number(elapsed.toFixed(1)));
                this.streamingTokensCount.set(tokenCount);
                if (elapsed > 0.2) {
                  this.streamingTokensPerSec.set(Math.round(tokenCount / elapsed));
                }

                this.streamingText.update((curr) => curr + part.text);
                const incremental = this.parseIncrementalSections(
                  this.streamingText(),
                  trace,
                  true,
                  targetEntry
                );
                this.currentDiagnosis.set(incremental);
              }
            }
          }
        } catch {
          // ignore partial JSON parse errors
        }
      }
    }

    // Flush any leftover buffer content
    if (buffer.trim().startsWith('data:')) {
      try {
        const dataStr = buffer.trim().replace(/^data:\s*/, '').trim();
        const parsed = JSON.parse(dataStr);
        const parts = parsed.candidates?.[0]?.content?.parts;
        if (Array.isArray(parts)) {
          for (const part of parts) {
            if (part.text) {
              this.streamingText.update((curr) => curr + part.text);
              const incremental = this.parseIncrementalSections(
                this.streamingText(),
                trace,
                true,
                targetEntry
              );
              this.currentDiagnosis.set(incremental);
            }
          }
        }
      } catch {
        // ignore
      }
    }

    const totalElapsed = (performance.now() - startTime) / 1000;
    this.streamingDurationSec.set(Number(totalElapsed.toFixed(1)));
  }

  /**
   * Streams chat completions from OpenAI-compatible endpoint via Server-Sent Events.
   * Auto-detects Google Gemini URLs / keys and routes to streamGeminiChat seamlessly.
   */
  private async streamOpenAiChat(
    cfg: AiConfig,
    systemPrompt: string,
    userPrompt: string,
    trace: Trace,
    targetEntry?: LogEntry
  ): Promise<void> {
    const isGoogle =
      (cfg.openaiBaseUrl && cfg.openaiBaseUrl.includes('google')) ||
      (cfg.openaiApiKey && cfg.openaiApiKey.startsWith('AIzaSy')) ||
      (cfg.openaiModel && cfg.openaiModel.startsWith('gemini'));

    if (isGoogle) {
      return this.streamGeminiChat(
        {
          ...cfg,
          geminiApiKey: cfg.geminiApiKey || cfg.openaiApiKey,
          geminiBaseUrl: cfg.openaiBaseUrl,
          geminiModel: cfg.openaiModel.startsWith('gemini') ? cfg.openaiModel : 'gemini-3.8-flash',
        },
        systemPrompt,
        userPrompt,
        trace,
        targetEntry
      );
    }

    let baseUrl = cfg.openaiBaseUrl.replace(/\/+$/, '');
    if (baseUrl.endsWith('/chat/completions')) {
      baseUrl = baseUrl.replace(/\/chat\/completions$/, '');
    }
    const chatUrl = `${baseUrl}/chat/completions`;

    const profile = cfg.speedProfile || 'turbo';
    const maxTokens = profile === 'turbo' ? 240 : profile === 'balanced' ? 320 : 440;

    const payload = {
      model: cfg.openaiModel || 'gpt-4o-mini',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      stream: true,
      temperature: 0.2,
      max_tokens: maxTokens,
    };

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    };
    if (cfg.openaiApiKey) {
      headers['Authorization'] = `Bearer ${cfg.openaiApiKey}`;
    }

    const startTime = performance.now();
    let tokenCount = 0;
    this.streamingDurationSec.set(0);
    this.streamingTokensCount.set(0);
    this.streamingTokensPerSec.set(0);

    let response: Response;
    try {
      response = await fetch(chatUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: this.abortController?.signal,
      });
    } catch (err: unknown) {
      throw new Error(`Failed to reach ${chatUrl}. Check your endpoint and internet connection.`);
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(`API Error (${response.status}): ${errText || response.statusText}`);
    }

    if (!response.body) {
      throw new Error('No response body received from OpenAI stream.');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:')) continue;

        const dataStr = trimmed.replace(/^data:\s*/, '');
        if (dataStr === '[DONE]') {
          const totalElapsed = (performance.now() - startTime) / 1000;
          this.streamingDurationSec.set(Number(totalElapsed.toFixed(1)));
          return;
        }

        try {
          const parsed = JSON.parse(dataStr);
          const delta = parsed.choices?.[0]?.delta?.content;
          if (delta) {
            tokenCount++;
            const elapsed = (performance.now() - startTime) / 1000;
            this.streamingDurationSec.set(Number(elapsed.toFixed(1)));
            this.streamingTokensCount.set(tokenCount);
            if (elapsed > 0.2) {
              this.streamingTokensPerSec.set(Math.round(tokenCount / elapsed));
            }

            this.streamingText.update((curr) => curr + delta);
            const incremental = this.parseIncrementalSections(
              this.streamingText(),
              trace,
              true,
              targetEntry
            );
            this.currentDiagnosis.set(incremental);
          }
        } catch {
          // ignore parse errors
        }
      }
    }
  }

  /**
   * Sends a follow-up question in the active investigation thread, anchoring to the
   * sanitized high-signal trace context, 3-part diagnosis, and recent turns.
   */
  async sendFollowUpMessage(question: string): Promise<void> {
    const trimmed = (question || '').trim();
    if (!trimmed || this.isStreaming()) return;

    const trace = this.activeTrace();
    if (!trace) return;

    // 1. Sanitize user question through privacy sanitizer
    const sanitizedQuestion = this.sanitizer.sanitizeText(trimmed);

    // 2. Add user message and assistant placeholder message
    const userMsgId = `user-${Date.now()}`;
    const assistantMsgId = `asst-${Date.now()}`;
    const userMsg: AiChatMessage = {
      id: userMsgId,
      role: 'user',
      content: sanitizedQuestion,
      timestamp: Date.now(),
    };
    const assistantMsg: AiChatMessage = {
      id: assistantMsgId,
      role: 'assistant',
      content: '',
      timestamp: Date.now(),
      isStreaming: true,
    };

    this.chatMessages.update((msgs) => [...msgs, userMsg, assistantMsg]);
    this.isStreaming.set(true);
    this.error.set(null);
    this.abortController = new AbortController();

    const cfg = this.config();
    const lang = cfg.language;
    const diag = this.currentDiagnosis();
    const entry = this.activeEntry();

    const languageInstruction =
      lang === 'ar'
        ? 'LANGUAGE: Answer in concise, direct Arabic. Keep technical identifiers (Class.method, com.fawry.*, SQL, HTTP codes, endpoints, code) in English. Zero greetings or filler.'
        : 'LANGUAGE: Answer in crisp, direct engineering English. Zero greetings, zero repetition, zero filler.';

    const compactContext = this.buildCompactTraceContext(trace, entry || undefined);
    const diagSummary = diag
      ? `\nCurrent Diagnosis:\n- Type: ${diag.type} | Origin: ${diag.origin}\n- Problem: ${diag.problem || diag.errorOrBottleneckType}\n- Why: ${diag.rootCause}\n- Fix: ${diag.steps.join('; ')}`
      : '';

    const systemPrompt = `You are a Principal Backend & Observability Engineer answering a developer's follow-up question on a microservice trace.
${compactContext}${diagSummary}

Instructions:
- Lead with the direct answer in the first sentence.
- Keep the reply short and concrete (2-4 crisp bullet points or <= 90 words; add a short fenced code snippet <= 8 lines only if requested or directly needed).
- Cite exact classes, services, endpoints, or SQL from the trace—never guess.
- If diagnosis TYPE is NO_ISSUE, affirm no defect was found and do not suggest code or server changes unless new log evidence appears in the question.
- Keep TYPE (NO_ISSUE | CODE | SERVER_CONFIG | MIXED) consistent with the current diagnosis unless the user cites new log evidence.
${languageInstruction}`;

    // Keep only the last 4 messages (2 prior turns) so inference stays fast
    const priorHistory = this.chatMessages()
      .slice(0, -2)
      .slice(-4)
      .map((m) => ({ role: m.role, content: m.content.slice(0, 600) }));

    const onChunk = (chunk: string) => {
      assistantMsg.content += chunk;
      this.chatMessages.update((list) => {
        const copy = [...list];
        const idx = copy.findIndex((m) => m.id === assistantMsgId);
        if (idx !== -1) {
          copy[idx] = { ...copy[idx], content: assistantMsg.content };
        }
        return copy;
      });
    };

    try {
      if (cfg.provider === 'ollama') {
        await this.streamFollowUpOllama(cfg, systemPrompt, priorHistory, sanitizedQuestion, onChunk);
      } else if (cfg.provider === 'gemini') {
        await this.streamFollowUpGemini(cfg, systemPrompt, priorHistory, sanitizedQuestion, onChunk);
      } else {
        await this.streamFollowUpOpenAi(cfg, systemPrompt, priorHistory, sanitizedQuestion, onChunk);
      }
    } catch (err: unknown) {
      if (this.abortController?.signal?.aborted) {
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.error.set(msg);
      if (!assistantMsg.content) {
        onChunk(`*[Error: ${msg}]*`);
      }
    } finally {
      this.chatMessages.update((list) => {
        const copy = [...list];
        const idx = copy.findIndex((m) => m.id === assistantMsgId);
        if (idx !== -1) {
          copy[idx] = { ...copy[idx], isStreaming: false };
        }
        return copy;
      });
      this.isStreaming.set(false);
      this.abortController = null;
    }
  }

  private async streamFollowUpOllama(
    cfg: AiConfig,
    systemPrompt: string,
    history: { role: 'user' | 'assistant'; content: string }[],
    newQuestion: string,
    onChunk: (chunk: string) => void
  ): Promise<void> {
    const baseUrl = cfg.ollamaBaseUrl.replace(/\/+$/, '');
    const chatUrl = `${baseUrl}/api/chat`;

    const messages = [
      { role: 'system', content: systemPrompt },
      ...history,
      { role: 'user', content: newQuestion },
    ];

    const profile = cfg.speedProfile || 'turbo';
    const numPredict = profile === 'turbo' ? 220 : profile === 'balanced' ? 320 : 420;

    const options: Record<string, any> = {
      num_ctx: 2048,
      num_predict: numPredict,
      temperature: 0.2,
      top_k: 25,
      top_p: 0.85,
      repeat_penalty: 1.1,
    };
    if (cfg.numThread && cfg.numThread > 0) {
      options['num_thread'] = cfg.numThread;
    }

    const payload = {
      model: cfg.ollamaModel || 'qwen2.5-coder:1.5b',
      messages,
      stream: true,
      keep_alive: cfg.keepAlive || '30m',
      options,
    };

    const startTime = performance.now();
    let tokenCount = 0;
    this.streamingDurationSec.set(0);
    this.streamingTokensCount.set(0);
    this.streamingTokensPerSec.set(0);

    const response = await fetch(chatUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/x-ndjson, text/event-stream, */*',
      },
      body: JSON.stringify(payload),
      signal: this.abortController?.signal,
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(`Ollama Error (${response.status}): ${errText || response.statusText}`);
    }
    if (!response.body) {
      throw new Error('No response body from Ollama stream.');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed.message?.content) {
            tokenCount++;
            const elapsed = (performance.now() - startTime) / 1000;
            this.streamingDurationSec.set(Number(elapsed.toFixed(1)));
            this.streamingTokensCount.set(tokenCount);
            if (elapsed > 0.2) {
              this.streamingTokensPerSec.set(Math.round(tokenCount / elapsed));
            }
            onChunk(parsed.message.content);
          }
        } catch {}
      }
    }

    if (buffer.trim()) {
      try {
        const parsed = JSON.parse(buffer.trim());
        if (parsed.message?.content) {
          onChunk(parsed.message.content);
        }
      } catch {}
    }
  }

  private async streamFollowUpGemini(
    cfg: AiConfig,
    systemPrompt: string,
    history: { role: 'user' | 'assistant'; content: string }[],
    newQuestion: string,
    onChunk: (chunk: string) => void
  ): Promise<void> {
    const rawUrl = cfg.geminiBaseUrl || 'https://generativelanguage.googleapis.com/v1beta';
    const rawKey = cfg.geminiApiKey || cfg.openaiApiKey || '';
    const rawModel =
      cfg.geminiModel || (cfg.openaiModel.startsWith('gemini') ? cfg.openaiModel : 'gemini-3.8-flash');

    const { normalizedBaseUrl, normalizedModel, extractedKey } = normalizeGeminiConfig(
      rawUrl,
      rawModel,
      rawKey
    );

    if (!extractedKey) {
      throw new Error('Gemini API key is required. Please check your AI Settings.');
    }

    const streamUrl = `${normalizedBaseUrl}/models/${normalizedModel}:streamGenerateContent?alt=sse&key=${encodeURIComponent(
      extractedKey
    )}`;

    const contents: { role: 'user' | 'model'; parts: { text: string }[] }[] = [];
    for (const m of history) {
      const role = m.role === 'assistant' ? 'model' : 'user';
      contents.push({ role, parts: [{ text: m.content }] });
    }
    contents.push({ role: 'user', parts: [{ text: newQuestion }] });

    const profile = cfg.speedProfile || 'turbo';
    const maxOutputTokens = profile === 'turbo' ? 360 : profile === 'balanced' ? 480 : 640;

    const payload = {
      systemInstruction: {
        parts: [{ text: systemPrompt }],
      },
      contents,
      generationConfig: {
        temperature: 0.2,
        topP: 0.85,
        topK: 20,
        maxOutputTokens,
      },
    };

    const startTime = performance.now();
    let tokenCount = 0;
    this.streamingDurationSec.set(0);
    this.streamingTokensCount.set(0);
    this.streamingTokensPerSec.set(0);

    const response = await fetch(streamUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': extractedKey,
      },
      body: JSON.stringify(payload),
      signal: this.abortController?.signal,
    });

    if (!response.ok) {
      let errDetails = '';
      try {
        const errJson = await response.json();
        errDetails = errJson.error?.message || errJson.message || JSON.stringify(errJson);
      } catch {
        errDetails = await response.text().catch(() => response.statusText);
      }
      throw new Error(`Gemini API Error (${response.status}): ${errDetails}`);
    }

    if (!response.body) {
      throw new Error('No response body from Gemini stream.');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:')) continue;
        const dataStr = trimmed.replace(/^data:\s*/, '').trim();
        if (!dataStr || dataStr === '[DONE]') continue;

        try {
          const parsed = JSON.parse(dataStr);
          const parts = parsed.candidates?.[0]?.content?.parts;
          if (Array.isArray(parts)) {
            for (const part of parts) {
              if (part.text) {
                tokenCount += Math.max(1, Math.round(part.text.length / 4));
                const elapsed = (performance.now() - startTime) / 1000;
                this.streamingDurationSec.set(Number(elapsed.toFixed(1)));
                this.streamingTokensCount.set(tokenCount);
                if (elapsed > 0.2) {
                  this.streamingTokensPerSec.set(Math.round(tokenCount / elapsed));
                }
                onChunk(part.text);
              }
            }
          }
        } catch {}
      }
    }

    if (buffer.trim().startsWith('data:')) {
      try {
        const dataStr = buffer.trim().replace(/^data:\s*/, '').trim();
        const parsed = JSON.parse(dataStr);
        const parts = parsed.candidates?.[0]?.content?.parts;
        if (Array.isArray(parts)) {
          for (const part of parts) {
            if (part.text) {
              onChunk(part.text);
            }
          }
        }
      } catch {}
    }
  }

  private async streamFollowUpOpenAi(
    cfg: AiConfig,
    systemPrompt: string,
    history: { role: 'user' | 'assistant'; content: string }[],
    newQuestion: string,
    onChunk: (chunk: string) => void
  ): Promise<void> {
    const isGoogle =
      (cfg.openaiBaseUrl && cfg.openaiBaseUrl.includes('google')) ||
      (cfg.openaiApiKey && cfg.openaiApiKey.startsWith('AIzaSy')) ||
      (cfg.openaiModel && cfg.openaiModel.startsWith('gemini'));

    if (isGoogle) {
      return this.streamFollowUpGemini(
        {
          ...cfg,
          geminiApiKey: cfg.geminiApiKey || cfg.openaiApiKey,
          geminiBaseUrl: cfg.openaiBaseUrl,
          geminiModel: cfg.openaiModel.startsWith('gemini') ? cfg.openaiModel : 'gemini-3.8-flash',
        },
        systemPrompt,
        history,
        newQuestion,
        onChunk
      );
    }

    let baseUrl = cfg.openaiBaseUrl.replace(/\/+$/, '');
    if (baseUrl.endsWith('/chat/completions')) {
      baseUrl = baseUrl.replace(/\/chat\/completions$/, '');
    }
    const chatUrl = `${baseUrl}/chat/completions`;

    const messages = [
      { role: 'system', content: systemPrompt },
      ...history,
      { role: 'user', content: newQuestion },
    ];

    const profile = cfg.speedProfile || 'turbo';
    const maxTokens = profile === 'turbo' ? 280 : profile === 'balanced' ? 380 : 520;

    const payload = {
      model: cfg.openaiModel || 'gpt-4o-mini',
      messages,
      stream: true,
      temperature: 0.2,
      max_tokens: maxTokens,
    };

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    };
    if (cfg.openaiApiKey) {
      headers['Authorization'] = `Bearer ${cfg.openaiApiKey}`;
    }

    const startTime = performance.now();
    let tokenCount = 0;
    this.streamingDurationSec.set(0);
    this.streamingTokensCount.set(0);
    this.streamingTokensPerSec.set(0);

    const response = await fetch(chatUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: this.abortController?.signal,
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(`OpenAI Error (${response.status}): ${errText || response.statusText}`);
    }
    if (!response.body) {
      throw new Error('No response body from OpenAI stream.');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:')) continue;
        const dataStr = trimmed.replace(/^data:\s*/, '');
        if (dataStr === '[DONE]') return;

        try {
          const parsed = JSON.parse(dataStr);
          const delta = parsed.choices?.[0]?.delta?.content;
          if (delta) {
            tokenCount++;
            const elapsed = (performance.now() - startTime) / 1000;
            this.streamingDurationSec.set(Number(elapsed.toFixed(1)));
            this.streamingTokensCount.set(tokenCount);
            if (elapsed > 0.2) {
              this.streamingTokensPerSec.set(Math.round(tokenCount / elapsed));
            }
            onChunk(delta);
          }
        } catch {}
      }
    }
  }

  getChannelTitle(channel: DraftChannel): string {
    const lang = this.config().language;
    if (channel === 'teams_slack') return lang === 'ar' ? 'رسالة Teams / Slack' : 'Teams / Slack Message';
    if (channel === 'jira_ticket') return lang === 'ar' ? 'تعليق تذكرة / Jira' : 'Ticket / Jira Comment';
    if (channel === 'email') return lang === 'ar' ? 'بريد إلكتروني رسمي' : 'Formal Incident Email';
    return lang === 'ar' ? 'تعليق برمجي Git / PR' : 'Git / PR / Issue Technical Comment';
  }

  getChannelBadge(channel: DraftChannel): string {
    if (channel === 'teams_slack') return 'Teams / Slack Draft';
    if (channel === 'jira_ticket') return 'Jira / Ticket Update';
    if (channel === 'email') return 'Formal Email Draft';
    return 'PR / Issue Review Comment';
  }

  buildChannelDraftPrompt(
    channel: DraftChannel,
    trace: Trace,
    diagnosis: TraceDiagnosis | null,
    chatHistory: AiChatMessage[]
  ): { systemPrompt: string; userPrompt: string } {
    const lang = this.config().language;
    const languageInstruction =
      lang === 'ar'
        ? 'LANGUAGE: Write in concise, direct Arabic. Keep technical identifiers (Class.method, com.fawry.*, SQL, HTTP codes, code blocks) in English. Zero filler.'
        : 'LANGUAGE: Write in crisp, high-signal English. Zero fluff or filler.';

    let channelGuidelines = '';
    if (channel === 'teams_slack') {
      channelGuidelines = `Format as a concise, high-signal Teams / Slack incident update (under 90 words):
- **Problem:** What failed, service/origin, and HTTP/error status.
- **Why It Happened:** Direct root cause in 1 sentence.
- **How to Fix:** Concrete fix/action underway.`;
    } else if (channel === 'jira_ticket') {
      channelGuidelines = `Format as a crisp, structured Jira Issue / Bug Ticket comment (under 150 words):
- **1. Problem:** Failing service, origin (\`Class.method:line\`), and exact error/latency.
- **2. Why It Happened:** Direct technical root cause.
- **3. How to Fix:** Concrete fix steps + verification check.`;
    } else if (channel === 'email') {
      channelGuidelines = `Format as a concise formal engineering incident communication email (under 130 words):
- **Subject:** [Incident] Trace ${trace.traceId} — ${diagnosis?.failingService || 'Service'}
- **Problem:** Crisp 1-sentence summary of what failed and where.
- **Why It Happened:** Direct technical root cause.
- **How to Fix:** Concrete remediation steps.`;
    } else {
      channelGuidelines = `Format as a direct Git / GitHub / GitLab Pull Request or Issue technical review comment (under 140 words):
- **Problem:** Exact defect/bottleneck at \`Class.method:line\`.
- **Why It Happened:** Direct code-level root cause.
- **How to Fix:** Short actionable steps + minimal code snippet (\`\`\`java <= 8 lines).`;
    }

    const noIssueNote =
      diagnosis?.type === 'NO_ISSUE'
        ? 'Diagnosis TYPE is NO_ISSUE: state clearly that logs show healthy execution and no remediation is required — do not invent an incident.'
        : '';

    const systemPrompt = `You are a Principal Backend & Incident Lead drafting a sharp engineering update for a diagnosed trace.
${noIssueNote}
${channelGuidelines}
${languageInstruction}`;

    const n1 = trace.n1Patterns[0];
    const n1Details = n1
      ? `\nN+1: ${n1.count}x '${this.sanitizer.sanitizeText(n1.signature).slice(0, 100)}' (~${n1.wastedDurationMs}ms in ${n1.service})`
      : '';

    const chatContext =
      chatHistory.length > 0
        ? `\nFollow-Up Notes:\n${chatHistory
            .slice(-2)
            .map((m) => `${m.role.toUpperCase()}: ${this.sanitizer.sanitizeText(m.content).slice(0, 240)}`)
            .join('\n')}`
        : '';

    const problemSummary =
      diagnosis?.problem ||
      (diagnosis?.errorOrBottleneckType
        ? `${diagnosis.errorOrBottleneckType} in ${diagnosis.failingService}`
        : 'Under investigation');

    const userPrompt = `CHANNEL: ${channel.toUpperCase()}
Trace ID: ${trace.traceId} (${trace.durationMs}ms | ${trace.services.join(' › ')})
Type: ${diagnosis?.type || 'CODE'} | Service: ${diagnosis?.failingService || 'Unknown'} | Origin: ${diagnosis?.origin || 'Unknown'}
Problem: ${this.sanitizer.sanitizeText(problemSummary)}
Why It Happened: ${this.sanitizer.sanitizeText(diagnosis?.rootCause || 'Under investigation')}
How to Fix: ${this.sanitizer.sanitizeText(diagnosis?.steps.join('; ') || 'None specified')}${n1Details}${chatContext}

Output ONLY the final concise channel message now.`;

    return { systemPrompt, userPrompt };
  }

  async generateChannelReply(channel: DraftChannel): Promise<void> {
    if (this.isStreaming()) return;
    const trace = this.activeTrace();
    if (!trace) return;

    const diag = this.currentDiagnosis();
    const chatHistory = this.chatMessages();

    const title = this.getChannelTitle(channel);
    const badge = this.getChannelBadge(channel);

    const draft: ChannelDraft = {
      channel,
      title,
      badge,
      content: '',
      timestamp: Date.now(),
      isStreaming: true,
    };
    this.activeChannelDraft.set(draft);
    this.isStreaming.set(true);
    this.error.set(null);
    this.abortController = new AbortController();

    const cfg = this.config();
    const { systemPrompt, userPrompt } = this.buildChannelDraftPrompt(channel, trace, diag, chatHistory);

    const onChunk = (chunk: string) => {
      draft.content += chunk;
      this.activeChannelDraft.set({ ...draft });
    };

    try {
      if (cfg.provider === 'ollama') {
        await this.streamFollowUpOllama(cfg, systemPrompt, [], userPrompt, onChunk);
      } else if (cfg.provider === 'gemini') {
        await this.streamFollowUpGemini(cfg, systemPrompt, [], userPrompt, onChunk);
      } else {
        await this.streamFollowUpOpenAi(cfg, systemPrompt, [], userPrompt, onChunk);
      }
    } catch (err: unknown) {
      if (this.abortController?.signal?.aborted) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.error.set(msg);
      if (!draft.content) {
        onChunk(`*[Draft Error: ${msg}]*`);
      }
    } finally {
      this.activeChannelDraft.update((d) => (d ? { ...d, isStreaming: false } : null));
      this.isStreaming.set(false);
      this.abortController = null;
    }
  }
}
