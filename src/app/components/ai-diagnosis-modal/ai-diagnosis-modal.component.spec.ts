import { ComponentFixture, TestBed } from '@angular/core/testing';
import { AiDiagnosisModalComponent } from './ai-diagnosis-modal.component';
import { AiExplainerService } from '../../services/ai-explainer.service';
import { I18nService } from '../../services/i18n.service';
import { AI_DIAGNOSIS_DIALOG_CONFIG } from '../../app';
import { Trace, TraceDiagnosis } from '../../models/log-entry.model';

describe('AiDiagnosisModalComponent', () => {
  let component: AiDiagnosisModalComponent;
  let fixture: ComponentFixture<AiDiagnosisModalComponent>;
  let aiService: AiExplainerService;

  const mockTrace: Trace = {
    traceId: 'trace-test-101',
    durationMs: 1450,
    logCount: 15,
    services: ['gateway', 'order-service'],
    serviceHops: ['gateway', 'order-service'],
    sourceFiles: ['orders.log'],
    fileHops: ['orders.log'],
    fileContributions: [],
    criticalCount: 1,
    warningCount: 0,
    hasN1: true,
    n1Patterns: [],
    entries: [],
    waterfallSteps: [],
  };

  const mockDiagnosis: TraceDiagnosis = {
    traceId: 'trace-test-101',
    type: 'CODE',
    origin: 'OrderService.createOrder (OrderService.java:142)',
    rootCause: 'N+1 query bottleneck in order-service wasting 1,200ms.',
    steps: [
      'Gateway forwarded order request to order-service.',
      'OrderService executed 24 consecutive branch queries.',
      'Blocking execution resulted in 1450ms thread latency.',
    ],
    severity: 'critical',
    tldr: 'N+1 query bottleneck in order-service wasting 1,200ms.',
    failingService: 'order-service',
    codeOrigin: 'OrderService.createOrder (OrderService.java:142)',
    errorOrBottleneckType: 'SELECT * FROM branches WHERE id = ? (24x · 1,420ms)',
    rootCauseSteps: [
      'Gateway forwarded order request to order-service.',
      'OrderService executed 24 consecutive branch queries.',
      'Blocking execution resulted in 1450ms thread latency.',
    ],
    fixExplanation: 'Batch query using JOIN FETCH to eliminate individual round-trips.',
    fixCode: '@Query("SELECT o FROM Order o JOIN FETCH o.branches")\nList<Order> findAllWithBranches();',
    timestamp: Date.now(),
  };

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [AiDiagnosisModalComponent],
      providers: [AiExplainerService, I18nService],
    }).compileComponents();

    fixture = TestBed.createComponent(AiDiagnosisModalComponent);
    component = fixture.componentInstance;
    aiService = TestBed.inject(AiExplainerService);
    aiService.activeTrace.set(mockTrace);
    aiService.currentDiagnosis.set(mockDiagnosis);
    fixture.detectChanges();
  });

  it('should create the modal component', () => {
    expect(component).toBeTruthy();
  });

  it('should display the Trace ID in the modal header', () => {
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('trace-test-101');
    expect(el.textContent).toContain('Thread Root Cause Diagnosis');
  });

  it('should render Block 1: Issue Classification, Origin, and Problem section', () => {
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Code Issue');
    expect(el.textContent).toContain('OrderService.createOrder (OrderService.java:142)');
    expect(el.textContent).toContain('Problem');
    expect(el.textContent).toContain('SELECT * FROM branches WHERE id = ?');
  });

  it('should render Block 2: Why It Happened section with concise root cause', () => {
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Why It Happened');
    expect(el.textContent).toContain('N+1 query bottleneck in order-service');
  });

  it('should render Block 3: How to Fix section with actionable steps', () => {
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('How to Fix');
    expect(el.textContent).toContain('Gateway forwarded order request to order-service.');
    expect(el.textContent).toContain('OrderService executed 24 consecutive branch queries.');
  });

  it('should correctly evaluate isCodeIssue for CODE vs SERVER_CONFIG', () => {
    expect(component.isCodeIssue()).toBe(true);

    // When server config
    aiService.currentDiagnosis.set({
      ...mockDiagnosis,
      type: 'SERVER_CONFIG',
    });
    fixture.detectChanges();
    expect(component.isCodeIssue()).toBe(false);

    // Reset back
    aiService.currentDiagnosis.set(mockDiagnosis);
    fixture.detectChanges();
  });

  it('should render code snippet when fixCode is present', () => {
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Code Patch');
    expect(el.textContent).toContain('Copy Code');
    expect(el.textContent).toContain('JOIN FETCH');
  });

  it('should close on escape key', () => {
    const spy = vi.spyOn(aiService, 'closeDiagnosisModal');
    component.handleKeyDown(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(spy).toHaveBeenCalled();
  });

  it('should switch language to Arabic, bind dir="rtl", and show المشكلة / السبب / الحل', () => {
    component.switchLanguage('ar');
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const modalBody = el.querySelector('[dir="rtl"]');
    expect(modalBody).toBeTruthy();
    expect(aiService.config().language).toBe('ar');
    expect(el.textContent).toContain('المشكلة');
    expect(el.textContent).toContain('السبب');
    expect(el.textContent).toContain('الحل');
  });

  it('should disable Material default dialog animations and apply macOS exit state before detach', async () => {
    expect(AI_DIAGNOSIS_DIALOG_CONFIG.enterAnimationDuration).toBe('0ms');
    expect(AI_DIAGNOSIS_DIALOG_CONFIG.exitAnimationDuration).toBe('0ms');
    expect(AI_DIAGNOSIS_DIALOG_CONFIG.panelClass).toBe('ai-macos-dialog-panel');
    expect(AI_DIAGNOSIS_DIALOG_CONFIG.backdropClass).toBe('ai-macos-dialog-backdrop');

    aiService.isModalOpen.set(true);
    aiService.closeDiagnosisModal();
    fixture.detectChanges();

    // During 180ms macOS exit curve, modal stays mounted with .is-closing
    expect(aiService.isModalClosing()).toBe(true);
    expect(aiService.isModalOpen()).toBe(true);
    const modalWindow = (fixture.nativeElement as HTMLElement).querySelector('.primary-modal-window');
    expect(modalWindow?.classList.contains('is-closing')).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, AiExplainerService.MODAL_EXIT_MS + 20));
    expect(aiService.isModalClosing()).toBe(false);
    expect(aiService.isModalOpen()).toBe(false);
  });

  it('should switch speed profile and render speed controls', () => {
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Turbo');
    expect(el.textContent).toContain('Balanced');
    expect(el.textContent).toContain('Deep');

    component.setSpeedProfile('deep');
    expect(aiService.config().speedProfile).toBe('deep');
  });

  it('should render Generate Prompt button and generate code-only fix prompt', async () => {
    // Mock navigator.clipboard
    const clipboardSpy = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, {
      clipboard: { writeText: clipboardSpy },
    });

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Generate Prompt');

    component.generatePrompt(mockDiagnosis);
    expect(component.isPromptViewerOpen()).toBe(true);

    const promptText = component.generatedPromptText();
    expect(promptText).toContain('Developer Code-Fix Request');
    expect(promptText).toContain('**Trace ID:** `trace-test-101`');
    expect(promptText).toContain('OrderService.createOrder (OrderService.java:142)');
    expect(promptText).toContain('The root cause is located inside our **application source code**');
    expect(promptText).toContain('This is **NOT** a database server, infrastructure, or network configuration issue');
    expect(promptText).toContain('Do NOT propose server tuning, connection pool resizing, or VM scaling');
    expect(promptText).toContain('Automated Verification & Regression Test');

    expect(clipboardSpy).toHaveBeenCalledWith(promptText);

    fixture.detectChanges();
    expect(el.textContent).toContain('AI Coding Assistant Prompt (Code-Only Fix)');

    // Verify secondary modal opened on top with z-[60]
    const secondaryModal = el.querySelector('.z-\\[60\\]');
    expect(secondaryModal).toBeTruthy();

    // Verify pressing Escape closes only the secondary prompt modal
    const closeSpy = vi.spyOn(aiService, 'closeDiagnosisModal');
    component.handleKeyDown(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(component.isPromptModalOpen()).toBe(false);
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it('should render Quick Follow-Up Suggestion Chips and send prompt on click', () => {
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Confirm if this is the true root cause or cascading');
    expect(el.textContent).toContain('Check for N+1 calls or latency bottlenecks');
    expect(el.textContent).toContain('How do I fix this safely without side effects?');
    expect(el.textContent).toContain('What should I ask the other service / support team?');

    const sendSpy = vi.spyOn(aiService, 'sendFollowUpMessage').mockResolvedValue(undefined);
    component.askQuickQuestion('Confirm if this is the true root cause or cascading');
    expect(sendSpy).toHaveBeenCalledWith('Confirm if this is the true root cause or cascading');
  });

  it('should send follow-up message on input submit and clear input', () => {
    const sendSpy = vi.spyOn(aiService, 'sendFollowUpMessage').mockResolvedValue(undefined);
    component.followUpInput.set('Is there any retry mechanism for this call?');
    component.sendFollowUp();
    expect(sendSpy).toHaveBeenCalledWith('Is there any retry mechanism for this call?');
    expect(component.followUpInput()).toBe('');
  });

  it('should render user and assistant chat bubbles in the conversation thread', () => {
    aiService.chatMessages.set([
      { id: 'msg-1', role: 'user', content: 'What is the safest fix?', timestamp: Date.now() },
      { id: 'msg-2', role: 'assistant', content: 'Use JOIN FETCH to batch the queries.', timestamp: Date.now() },
    ]);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('What is the safest fix?');
    expect(el.textContent).toContain('Use JOIN FETCH to batch the queries.');
    expect(el.textContent).toContain('Follow-Up Investigation Discussion');

    // Test Reset conversation button
    const resetSpy = vi.spyOn(aiService, 'resetChat');
    component.resetInvestigation();
    expect(resetSpy).toHaveBeenCalled();
  });

  it('should render multi-channel response drafter action strip and trigger generation', () => {
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Response Drafter:');
    expect(el.textContent).toContain('Generate Reply');
    expect(el.textContent).toContain('Export');

    const replySpy = vi.spyOn(aiService, 'generateChannelReply');
    component.selectedChannel.set('jira_ticket');
    component.generateReply();
    expect(replySpy).toHaveBeenCalledWith('jira_ticket');
  });

  it('should render generated channel draft card and copy draft', async () => {
    const clipboardSpy = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, {
      clipboard: { writeText: clipboardSpy },
    });

    aiService.activeChannelDraft.set({
      channel: 'teams_slack',
      title: 'Teams / Slack Message',
      badge: 'Teams Draft',
      content: '🚨 **Order Service Latency Incident (L142)**\nRoot cause: N+1 queries.',
      isStreaming: false,
      timestamp: Date.now(),
    });
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Teams Draft');
    expect(el.textContent).toContain('Order Service Latency Incident');

    const draft = aiService.activeChannelDraft()!;
    component.copyDraft(draft);
    await Promise.resolve();
    expect(clipboardSpy).toHaveBeenCalledWith(draft.content);
    expect(component.copiedDraft()).toBe(true);

    // Test clear draft
    component.ai.clearChannelDraft();
    expect(component.ai.activeChannelDraft()).toBeNull();
  });

  it('should trigger markdown report export and snapshot export', () => {
    if (!window.URL.createObjectURL) {
      window.URL.createObjectURL = vi.fn().mockReturnValue('blob:mock-url');
      window.URL.revokeObjectURL = vi.fn();
    } else {
      vi.spyOn(window.URL, 'createObjectURL').mockReturnValue('blob:mock-url');
      vi.spyOn(window.URL, 'revokeObjectURL').mockImplementation(() => {});
    }

    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    component.exportMarkdownReport();
    expect(clickSpy).toHaveBeenCalled();

    component.exportTraceSnapshot();
    expect(clickSpy).toHaveBeenCalledTimes(2);

    clickSpy.mockRestore();
  });
});
