import { ChangeDetectionStrategy, Component, ElementRef, HostListener, ViewChild, computed, effect, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatProgressBarModule } from '@angular/material/progress-bar';
import { MatTooltipModule } from '@angular/material/tooltip';
import { MatChipsModule } from '@angular/material/chips';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatSelectModule } from '@angular/material/select';
import { MatMenuModule } from '@angular/material/menu';
import { MatDialogRef } from '@angular/material/dialog';
import { MatSnackBar, MatSnackBarModule } from '@angular/material/snack-bar';
import { AiChatMessage, AiExplainerService, ChannelDraft, DraftChannel } from '../../services/ai-explainer.service';
import { I18nService } from '../../services/i18n.service';
import { LogAnalyzerService } from '../../services/log-analyzer.service';
import { LogSanitizerService } from '../../services/log-sanitizer.service';
import { extractTraceDiagnosticSummary } from '../../utils/trace-diagnostics';
import { TraceDiagnosis } from '../../models/log-entry.model';

function triggerFileDownload(content: string, filename: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

@Component({
  selector: 'app-ai-diagnosis-modal',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    MatButtonModule,
    MatIconModule,
    MatProgressBarModule,
    MatTooltipModule,
    MatChipsModule,
    MatFormFieldModule,
    MatSelectModule,
    MatMenuModule,
    MatSnackBarModule,
  ],
  templateUrl: './ai-diagnosis-modal.component.html',
  styleUrls: ['./ai-diagnosis-modal.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AiDiagnosisModalComponent {
  readonly ai = inject(AiExplainerService);
  readonly i18n = inject(I18nService);
  readonly analyzer = inject(LogAnalyzerService);
  readonly sanitizer = inject(LogSanitizerService);
  readonly dialogRef = inject(MatDialogRef<AiDiagnosisModalComponent>, { optional: true });
  private readonly snackBar = inject(MatSnackBar);

  // Multi-Channel Response Drafter State
  readonly selectedChannel = signal<DraftChannel>('teams_slack');
  readonly copiedDraft = signal<boolean>(false);

  readonly channelOptions = computed<{ id: DraftChannel; label: string; icon: string }[]>(() => {
    return [
      { id: 'teams_slack', label: this.i18n.t('channelTeamsSlack'), icon: 'forum' },
      { id: 'jira_ticket', label: this.i18n.t('channelJira'), icon: 'confirmation_number' },
      { id: 'email', label: this.i18n.t('channelEmail'), icon: 'mail' },
      { id: 'git_pr', label: this.i18n.t('channelGitPr'), icon: 'commit' },
    ];
  });

  readonly selectedChannelOption = computed(() => {
    const id = this.selectedChannel();
    const opts = this.channelOptions();
    return opts.find((o) => o.id === id) ?? opts[0];
  });

  readonly copiedTraceId = signal<boolean>(false);
  readonly copiedFix = signal<boolean>(false);
  readonly copiedAll = signal<boolean>(false);
  readonly copiedPrompt = signal<boolean>(false);
  readonly isPromptModalOpen = signal<boolean>(false);
  // Alias for backward compatibility
  readonly isPromptViewerOpen = this.isPromptModalOpen;
  readonly generatedPromptText = signal<string>('');

  // Multi-Turn Follow-Up Chat State
  readonly followUpInput = signal<string>('');
  readonly copiedChatMessageId = signal<string | null>(null);

  @ViewChild('modalBodyScroll') modalBodyScroll?: ElementRef<HTMLDivElement>;

  // Quick Follow-Up Suggestion Chips tailored to log & trace debugging
  readonly quickFollowUpChips = computed(() => {
    const lang = this.ai.config().language;
    if (lang === 'ar') {
      return [
        {
          icon: 'verified',
          label: this.i18n.t('chipTrueRootCause'),
          prompt: 'تأكيد ما إذا كان هذا هو السبب الجذري الفعلي أم خطأ متتالي',
        },
        {
          icon: 'speed',
          label: this.i18n.t('chipN1Bottleneck'),
          prompt: 'تحقق من وجود استدعاءات N+1 أو اختناقات في الأداء',
        },
        {
          icon: 'healing',
          label: this.i18n.t('chipSafeFix'),
          prompt: 'كيف يمكنني إصلاح هذا بأمان دون آثار جانبية؟',
        },
        {
          icon: 'contact_support',
          label: this.i18n.t('chipSupportTeam'),
          prompt: 'ما الذي يجب أن أطلبه من الفريق الآخر / فريق الدعم؟',
        },
      ];
    }
    return [
      {
        icon: 'verified',
        label: this.i18n.t('chipTrueRootCause'),
        prompt: 'Confirm if this is the true root cause or cascading',
      },
      {
        icon: 'speed',
        label: this.i18n.t('chipN1Bottleneck'),
        prompt: 'Check for N+1 calls or latency bottlenecks',
      },
      {
        icon: 'healing',
        label: this.i18n.t('chipSafeFix'),
        prompt: 'How do I fix this safely without side effects?',
      },
      {
        icon: 'contact_support',
        label: this.i18n.t('chipSupportTeam'),
        prompt: 'What should I ask the other service / support team?',
      },
    ];
  });

  // Derived conditional: only active when not streaming and issue is CODE
  readonly isCodeIssue = computed(() => !this.ai.isStreaming() && this.ai.currentDiagnosis()?.type === 'CODE');

  @HostListener('window:keydown', ['$event'])
  handleKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      if (this.isPromptModalOpen()) {
        this.closePromptModal();
      } else {
        this.close();
      }
    }
  }

  close(): void {
    this.ai.closeDiagnosisModal();
  }

  closePromptModal(): void {
    this.isPromptModalOpen.set(false);
  }

  reAnalyze(): void {
    const trace = this.ai.activeTrace();
    if (trace) {
      this.ai.reAnalyzeTrace(trace);
    }
  }

  toggleLanguage(): void {
    const current = this.ai.config().language;
    const next = current === 'ar' ? 'en' : 'ar';
    this.switchLanguage(next);
  }

  switchLanguage(lang: 'en' | 'ar'): void {
    this.ai.switchModalLanguage(lang);
  }

  setSpeedProfile(profile: 'turbo' | 'balanced' | 'deep'): void {
    this.ai.setSpeedProfile(profile);
    const trace = this.ai.activeTrace();
    if (trace && !this.ai.isStreaming()) {
      this.ai.diagnoseTrace(trace, true);
    }
  }

  copyTraceId(): void {
    const trace = this.ai.activeTrace();
    if (!trace) return;
    navigator.clipboard.writeText(trace.traceId).then(() => {
      this.copiedTraceId.set(true);
      setTimeout(() => this.copiedTraceId.set(false), 1800);
    });
  }

  copyFixCode(diagnosis: TraceDiagnosis): void {
    const code = diagnosis.fixCode || diagnosis.fixExplanation;
    if (!code) return;
    navigator.clipboard.writeText(code).then(() => {
      this.copiedFix.set(true);
      setTimeout(() => this.copiedFix.set(false), 2000);
    });
  }

  getProblemSummary(diagnosis: TraceDiagnosis): string {
    if (diagnosis.problem && diagnosis.problem.trim()) {
      return diagnosis.problem;
    }
    const where = diagnosis.origin || diagnosis.codeOrigin || diagnosis.failingService;
    const what = diagnosis.errorOrBottleneckType || diagnosis.tldr || diagnosis.rootCause;
    if (where && what && !what.includes(where)) {
      return `${what} in ${diagnosis.failingService} (${where}).`;
    }
    return what || diagnosis.rootCause;
  }

  copyFullReport(diagnosis: TraceDiagnosis): void {
    const problem = this.getProblemSummary(diagnosis);
    const text = `TRACE DIAGNOSIS: ${diagnosis.traceId}
Type: ${diagnosis.type} | Severity: ${diagnosis.severity}
Failing Service: ${diagnosis.failingService} | Origin: ${diagnosis.codeOrigin}

1. Problem:
${problem}

2. Why It Happened:
${diagnosis.rootCause}

3. How to Fix:
${diagnosis.steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}${
      diagnosis.fixCode ? `\n\nCode Patch:\n${diagnosis.fixCode}` : ''
    }`;

    navigator.clipboard.writeText(text).then(() => {
      this.copiedAll.set(true);
      setTimeout(() => this.copiedAll.set(false), 2000);
    });
  }

  buildCodeFixPrompt(diagnosis: TraceDiagnosis): string {
    const trace = this.ai.activeTrace();
    const traceId = diagnosis.traceId || trace?.traceId || 'unknown';
    const duration = trace?.durationMs ?? 0;
    const origin = diagnosis.origin || diagnosis.codeOrigin || 'Unknown origin';
    const failingService = diagnosis.failingService || trace?.services[trace?.services.length - 1] || 'microservice';
    const hops = trace?.serviceHops?.join(' › ') || failingService;
    const rootCause = diagnosis.rootCause || diagnosis.tldr;
    const stepsList = diagnosis.steps?.length > 0 ? diagnosis.steps : diagnosis.rootCauseSteps;

    // N+1 Anti-pattern details
    const n1 = trace?.n1Patterns?.[0];
    let n1Section = '';
    if (n1) {
      n1Section = `
### N+1 Anti-Pattern Details:
- **Call Type:** ${n1.callType}
- **Service:** ${n1.service}
- **Repeated Calls:** ${n1.count} queries in iteration loop
- **Wasted Time:** ~${n1.wastedDurationMs}ms (${n1.percentageOfTrace}% of trace duration)
- **Signature:** \`${n1.signature}\`
- **Sample Query:** \`${n1.sample}\`
- **Line Numbers:** Lines ${n1.lineNumbers.join(', ')}`;
    }

    // Errors / Exceptions details
    const errorEntry = trace?.entries?.find((e) => e.level === 'ERROR' || e.level === 'FATAL');
    let errorSection = '';
    if (errorEntry) {
      errorSection = `
### Error / Exception Details:
- **Service:** ${errorEntry.service}
- **Line:** ${errorEntry.lineNumber}
- **Level:** ${errorEntry.level}
- **Message:** ${errorEntry.message}
${
  errorEntry.rawLines?.length > 1
    ? `- **Stack Frames:**\n\`\`\`\n${errorEntry.rawLines.slice(0, 8).join('\n')}\n\`\`\``
    : ''
}`;
    }

    return `# Developer Code-Fix Request: Resolving Trace Bottleneck / Defect

## 1. Context & Architecture
A distributed trace in LogSlicer detected a defect/performance bottleneck in our microservices application.
**CRITICAL INSTRUCTION:** The root cause is located inside our **application source code** (controller, service, repository, entity mapping, or query layer). This is **NOT** a database server, infrastructure, or network configuration issue. Do NOT propose server tuning, connection pool resizing, or VM scaling. All fixes must be implemented strictly within the application source code.

### Trace Metadata:
- **Trace ID:** \`${traceId}\`
- **Total Duration:** ${duration}ms
- **Failing Service:** \`${failingService}\`
- **Code Origin / Method:** \`${origin}\`
- **Issue Classification:** \`${diagnosis.type || 'CODE'}\`
- **Bottleneck / Trigger:** \`${diagnosis.errorOrBottleneckType}\`
- **Severity Level:** \`${diagnosis.severity.toUpperCase()}\`
- **Service Hop Sequence:** ${hops}
${n1Section}${errorSection}

---

## 2. Root Cause & Execution Sequence
**Root Cause:** ${rootCause}

**Resolution Steps:**
${stepsList.map((step, idx) => `${idx + 1}. ${step}`).join('\n')}

---

## 3. Required Engineering Fix (Source Code Only)
Please act as a Principal Backend Software Engineer and provide the following:

1. **Root Cause Analysis in Source Code:**
   - Explain exactly why \`${origin}\` triggers this bottleneck or error in code.

2. **Complete Refactored Production Code:**
   - Provide the refactored code for the affected repository, service, or controller layer.
   ${
     n1
       ? `- Eliminate the iterative loop that executes single queries sequentially.
   - Batch database calls using Spring Data JPA \`@Query("... JOIN FETCH ...")\`, \`@EntityGraph\`, Hibernate \`@BatchSize\`, or a \`WHERE IN (:ids)\` query.
   - Ensure the entire batch is retrieved in exactly **1 single database round-trip**.`
       : `- Implement proper defensive guards, null validation, timeout handling, and resilient fallbacks.`
   }

3. **Automated Verification & Regression Test:**
   - Provide a unit or integration test (e.g., using JUnit 5, Mockito, or \`@DataJpaTest\`) verifying:
     - The business logic executes correctly.
     ${
       n1
         ? `- Exactly **1 database query** is issued (verifying zero N+1 query regressions).`
         : `- The exception or edge case is cleanly handled without thread blocking.`
     }

4. **Strict Architectural Constraint:**
   - Focus 100% on **application source code and SQL/JPA query structure**.
   - Do NOT suggest modifying server configuration files, database flags, or infrastructure parameters.`;
  }

  generatePrompt(diagnosis: TraceDiagnosis): void {
    const prompt = this.buildCodeFixPrompt(diagnosis);
    this.generatedPromptText.set(prompt);
    this.isPromptModalOpen.set(true);

    navigator.clipboard.writeText(prompt).then(() => {
      this.copiedPrompt.set(true);
      setTimeout(() => this.copiedPrompt.set(false), 1500);
    });
  }

  togglePromptViewer(): void {
    this.isPromptModalOpen.update((open) => !open);
  }

  copyGeneratedPrompt(): void {
    const text = this.generatedPromptText();
    if (!text) return;
    navigator.clipboard.writeText(text).then(() => {
      this.copiedPrompt.set(true);
      setTimeout(() => this.copiedPrompt.set(false), 1500);
    });
  }

  highlightTokens(text: string): string {
    return this.ai.highlightTechnicalTokens(text);
  }

  sendFollowUp(): void {
    const text = this.followUpInput().trim();
    if (!text || this.ai.isStreaming()) return;
    this.followUpInput.set('');
    this.ai.sendFollowUpMessage(text);
    setTimeout(() => this.scrollToBottom(), 100);
  }

  handleInputKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      this.sendFollowUp();
    }
  }

  askQuickQuestion(prompt: string): void {
    if (this.ai.isStreaming()) return;
    this.followUpInput.set('');
    this.ai.sendFollowUpMessage(prompt);
    setTimeout(() => this.scrollToBottom(), 100);
  }

  resetInvestigation(): void {
    this.ai.resetChat();
  }

  copyChatMessage(msg: AiChatMessage): void {
    navigator.clipboard.writeText(msg.content).then(() => {
      this.copiedChatMessageId.set(msg.id);
      setTimeout(() => this.copiedChatMessageId.set(null), 1800);
    });
  }

  scrollToBottom(): void {
    const el = this.modalBodyScroll?.nativeElement;
    if (el) {
      if (typeof el.scrollTo === 'function') {
        el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
      } else {
        el.scrollTop = el.scrollHeight;
      }
    }
  }

  formatChatMessage(text: string): string {
    return this.ai.formatStructuredMarkdown(text);
  }

  generateReply(): void {
    if (this.ai.isStreaming()) return;
    this.ai.generateChannelReply(this.selectedChannel());
    setTimeout(() => this.scrollToBottom(), 120);
  }

  copyDraft(draft: ChannelDraft): void {
    if (!draft.content) return;
    navigator.clipboard.writeText(draft.content).then(() => {
      this.copiedDraft.set(true);
      this.snackBar.open(this.i18n.t('channelDraftCopied'), 'OK', { duration: 2500 });
      setTimeout(() => this.copiedDraft.set(false), 2000);
    });
  }

  exportMarkdownReport(): void {
    const trace = this.ai.activeTrace();
    if (!trace) return;

    const diag = this.ai.currentDiagnosis();
    const summary = extractTraceDiagnosticSummary(trace);
    const chatHistory = this.ai.chatMessages();
    const draft = this.ai.activeChannelDraft();

    const timestampStr = new Date().toISOString();
    const failingService = diag?.failingService || trace.services[trace.services.length - 1] || 'microservice';
    const classification = diag?.type || 'CODE';
    const origin = diag?.origin || 'Unknown';
    const problem = diag ? this.getProblemSummary(diag) : 'Under investigation';
    const rootCause = diag?.rootCause || 'Under investigation';
    const steps = diag?.steps || [];

    // Format business context pills
    const businessItems = summary.businessContext
      .map((item) => `- **${item.label}:** \`${item.value}\``)
      .join('\n');

    // Format N+1 bottlenecks
    const n1Items = trace.n1Patterns
      .map(
        (n1) =>
          `- [${n1.severity}] **${n1.callType}** in **${n1.service}**: ${n1.count} calls to \`${n1.signature}\` wasting ~${n1.wastedDurationMs}ms (${n1.percentageOfTrace}%). Lines: ${n1.lineNumbers.join(', ')}\n  Sample Query: \`${n1.sample}\``
      )
      .join('\n');

    // Format Inter-Service RPC sequence
    const httpItems = summary.httpCalls
      .map(
        (h) =>
          `#${h.step}: ${h.sourceService} → ${h.targetService} | ${h.method} ${h.url} | Status: ${h.statusCode} ${h.statusText} (${h.durationMs ? h.durationMs + 'ms' : 'N/A'}${h.isSlow ? ' SLOW' : ''})`
      )
      .join('\n');

    // Cleaned com.fawry.* stack trace
    let stackFrames = '';
    if (summary.cleanedStackTrace && summary.cleanedStackTrace.groups.length > 0) {
      stackFrames = summary.cleanedStackTrace.groups
        .flatMap((g) => g.frames.map((f) => `    ${f.raw}`))
        .join('\n');
    }

    // Follow-up chat history
    const chatSection =
      chatHistory.length > 0
        ? `\n## Multi-Turn Follow-Up Discussion Thread\n` +
          chatHistory
            .map(
              (m) =>
                `### ${m.role === 'user' ? 'User Question' : 'AI Investigation Response'} (${new Date(
                  m.timestamp
                ).toLocaleTimeString()})\n${m.content}\n`
            )
            .join('\n')
        : '';

    // Channel draft
    const draftSection = draft
      ? `\n## Generated Channel Draft (${draft.badge})\n${draft.content}\n`
      : '';

    const rawReport = `# Incident & Distributed Trace Diagnostic Report
**Exported At:** ${timestampStr}
**Trace ID:** \`${trace.traceId}\`
**Duration:** ${trace.durationMs}ms
**Service Flow:** ${trace.serviceHops.join(' › ')}
**Participating Services:** ${trace.services.join(', ')}
**Classification:** \`${classification}\`
**Failing Service:** \`${failingService}\`
**Code Origin:** \`${origin}\`

---

## Domain Context Identifiers
${businessItems || 'None extracted.'}

---

## 1. Problem
${problem}

## 2. Why It Happened
${rootCause}

## 3. How to Fix
${steps.map((s, idx) => `${idx + 1}. ${s}`).join('\n')}

${diag?.fixCode ? `### Code Patch\n\`\`\`java\n${diag.fixCode}\n\`\`\`\n` : ''}

---

## Microservices Topology & Bottlenecks
${n1Items ? `### Detected N+1 Query Loops\n${n1Items}\n` : 'No N+1 query loops detected.\n'}
${httpItems ? `### Inter-Service HTTP Requests & RPC Sequence\n\`\`\`\n${httpItems}\n\`\`\`\n` : ''}
${stackFrames ? `### Cleaned Application Stack Trace\n\`\`\`\n${stackFrames}\n\`\`\`\n` : ''}
${chatSection}${draftSection}
---
*Report generated by LogSlicer Microservices Observability Engine. Sanitized client-side.*
`;

    // Ensure 100% privacy sanitization
    const sanitizedReport = this.sanitizer.sanitizeText(rawReport);
    triggerFileDownload(
      sanitizedReport,
      `incident-report-${trace.traceId}.md`,
      'text/markdown;charset=utf-8'
    );
    this.snackBar.open(this.i18n.t('markdownExported'), 'OK', { duration: 2500 });
  }

  exportTraceSnapshot(): void {
    const trace = this.ai.activeTrace();
    if (!trace) return;

    const diag = this.ai.currentDiagnosis();
    const summary = extractTraceDiagnosticSummary(trace);
    const chatHistory = this.ai.chatMessages();
    const draft = this.ai.activeChannelDraft();
    const uploadedFiles = this.analyzer.uploadedFiles();

    const snapshot = {
      version: '1.0',
      type: 'logslicer_snapshot',
      exportedAt: new Date().toISOString(),
      traceId: trace.traceId,
      trace,
      diagnosis: diag,
      chatHistory,
      channelDraft: draft,
      businessContext: summary.businessContext,
      rawFiles: uploadedFiles.map((f) => ({
        fileName: f.name,
        content: f.content,
        detectedService: f.detectedService,
      })),
    };

    const jsonStr = JSON.stringify(snapshot, null, 2);
    triggerFileDownload(
      jsonStr,
      `trace-${trace.traceId}.logslicer.json`,
      'application/json;charset=utf-8'
    );
    this.snackBar.open(this.i18n.t('snapshotExported'), 'OK', { duration: 2500 });
  }
}
