import { TestBed } from '@angular/core/testing';
import { AiExplainerService } from './ai-explainer.service';
import { LogSanitizerService } from './log-sanitizer.service';
import { Trace } from '../models/log-entry.model';

describe('AiExplainerService', () => {
  let service: AiExplainerService;

  const mockTrace: Trace = {
    traceId: 'trace-abc-123',
    durationMs: 450,
    logCount: 10,
    services: ['gateway', 'order-service'],
    serviceHops: ['gateway', 'order-service'],
    sourceFiles: ['gateway.log', 'orders.log'],
    fileHops: ['gateway.log', 'orders.log'],
    fileContributions: [],
    criticalCount: 1,
    warningCount: 0,
    hasN1: true,
    n1Patterns: [
      {
        id: 'n1-1',
        traceId: 'trace-abc-123',
        service: 'order-service',
        callType: 'DB_QUERY',
        severity: 'CRITICAL',
        signature: 'SELECT * FROM items WHERE id = ? AND token = "secret123"',
        sample: 'SELECT * FROM items WHERE id = 1 AND token = "secret123"',
        count: 20,
        wastedDurationMs: 380,
        percentageOfTrace: 84,
        lineNumbers: [10, 11, 12],
      },
    ],
    entries: [
      {
        id: 'e1',
        lineNumber: 10,
        endLineNumber: 10,
        hasTimestamp: true,
        level: 'ERROR',
        service: 'order-service',
        message: 'Failed with apiKey="sensitiveKey999"',
        rawLines: ['Failed with apiKey="sensitiveKey999"'],
        hasDuration: false,
        isSql: false,
        isHttp: false,
        callType: 'NONE',
        isNoise: false,
      },
    ],
    waterfallSteps: [],
  };

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [AiExplainerService, LogSanitizerService],
    });
    service = TestBed.inject(AiExplainerService);
  });

  it('should be created with default config', () => {
    expect(service).toBeTruthy();
    expect(service.config().provider).toBe('gemini');
    expect(service.config().ollamaModel).toBe('qwen2.5-coder:1.5b');
    expect(service.config().language).toBe('en');
    expect(service.config().speedProfile).toBe('turbo');
    expect(service.config().numThread).toBe(4);
    expect(service.config().keepAlive).toBe('30m');
  });

  it('should update speed profile and CPU thread tuning', () => {
    service.setSpeedProfile('balanced');
    expect(service.config().speedProfile).toBe('balanced');
    service.setNumThread(8);
    expect(service.config().numThread).toBe(8);
  });

  it('should filter framework reflection noise from stack trace', () => {
    const rawFrames = [
      'org.springframework.cglib.proxy.MethodProxy.invoke(MethodProxy.java:218)',
      'jdk.internal.reflect.NativeMethodAccessorImpl.invoke0(Native Method)',
      'com.example.orders.OrderService.calculateTotal(OrderService.java:120)',
      'org.apache.catalina.core.StandardWrapperValve.invoke(StandardWrapperValve.java:197)',
      'com.example.orders.OrderController.submit(OrderController.java:45)',
    ];

    const filtered = service.filterStackTrace(rawFrames);
    expect(filtered).toContain('com.example.orders.OrderService.calculateTotal(OrderService.java:120)');
    expect(filtered).toContain('com.example.orders.OrderController.submit(OrderController.java:45)');
    expect(filtered).not.toContain('org.springframework.cglib.proxy.MethodProxy.invoke(MethodProxy.java:218)');
    expect(filtered).not.toContain('jdk.internal.reflect.NativeMethodAccessorImpl.invoke0(Native Method)');
    expect(filtered).not.toContain('org.apache.catalina.core.StandardWrapperValve.invoke(StandardWrapperValve.java:197)');
  });

  it('should build structured JSON diagnostic prompt containing sanitized trace metrics', () => {
    const { systemPrompt, userPrompt } = service.buildJsonDiagnosticPrompt(mockTrace);
    expect(systemPrompt).toContain('Strict JSON Schema to return:');
    expect(systemPrompt).toContain('"type"');
    expect(systemPrompt).toContain('NO_ISSUE');
    expect(systemPrompt).toContain('"rootCause"');
    expect(systemPrompt).toContain('"steps"');
    expect(userPrompt).toContain('Trace ID: trace-abc-123');
    expect(userPrompt).toContain('Duration: 450 ms');
    expect(userPrompt).toContain('gateway › order-service');
    // Verify secrets are redacted
    expect(userPrompt).not.toContain('sensitiveKey999');
    expect(userPrompt).toContain('[REDACTED]');
  });

  it('should return NO_ISSUE for empty AI output on a healthy trace', () => {
    const healthy: Trace = {
      traceId: 'healthy-1',
      durationMs: 10,
      logCount: 2,
      services: ['gateway'],
      serviceHops: ['gateway'],
      sourceFiles: ['gateway.log'],
      fileHops: ['gateway.log'],
      fileContributions: [],
      criticalCount: 0,
      warningCount: 0,
      hasN1: false,
      n1Patterns: [],
      entries: [
        {
          id: 'h1',
          lineNumber: 1,
          endLineNumber: 1,
          hasTimestamp: true,
          level: 'INFO',
          service: 'gateway',
          message: 'GET /health 200',
          rawLines: ['GET /health 200'],
          hasDuration: false,
          isSql: false,
          isHttp: false,
          callType: 'NONE',
          isNoise: false,
        },
      ],
      waterfallSteps: [],
    };
    const diagnosis = service.parseIncrementalSections('', healthy, false);
    expect(diagnosis.type).toBe('NO_ISSUE');
    expect(diagnosis.fixCode).toBe('');
    expect(diagnosis.severity).toBe('healthy');
  });

  it('should parse valid JSON response into structured TraceDiagnosis', () => {
    const rawJson = `\`\`\`json
{
  "type": "CODE",
  "origin": "OrderService.java:142",
  "rootCause": "Critical N+1 database bottleneck in order-service.",
  "steps": [
    "Gateway routed request to order-service.",
    "OrderService looped 20 times executing individual queries.",
    "Wasted 380ms blocking thread."
  ],
  "severity": "critical",
  "tldr": "Critical N+1 database bottleneck in order-service.",
  "failingService": "order-service",
  "codeOrigin": "OrderService.java:142",
  "errorOrBottleneckType": "SELECT * FROM items WHERE id = ? (20x · 380ms)",
  "rootCauseSteps": [
    "Gateway routed request to order-service.",
    "OrderService looped 20 times executing individual queries.",
    "Wasted 380ms blocking thread."
  ],
  "fixExplanation": "Use JOIN FETCH to batch order item retrieval.",
  "fixCode": "@Query(\\"SELECT o FROM Order o JOIN FETCH o.items\\")"
}
\`\`\``;

    const diagnosis = service.parseDiagnosisResponse(rawJson, mockTrace);
    expect(diagnosis.type).toBe('CODE');
    expect(diagnosis.origin).toBe('OrderService.java:142');
    expect(diagnosis.rootCause).toContain('Critical N+1 database bottleneck');
    expect(diagnosis.steps.length).toBe(3);
    expect(diagnosis.severity).toBe('critical');
    expect(diagnosis.failingService).toBe('order-service');
    expect(diagnosis.codeOrigin).toBe('OrderService.java:142');
    expect(diagnosis.fixCode).toContain('JOIN FETCH');
  });

  it('should parse 3-part delimited sections (PROBLEM, WHY, HOW_TO_FIX) with embedded code patch', () => {
    const raw = `### TYPE CODE
### ORIGIN
com.fawry.orders.OrderService.createOrder:142 | order-service

### PROBLEM
POST /api/orders failed with HTTP 500 in order-service at OrderService.createOrder:142.

### WHY
Unchecked null supplier entity triggered a NullPointerException before validation.

### HOW_TO_FIX
1. Validate supplier entity presence before accessing supplier fields.
2. Return BusinessException(errorId=SUPPLIER_NOT_FOUND) when missing.
\`\`\`java
if (supplier == null) {
    throw new BusinessException("SUPPLIER_NOT_FOUND");
}
\`\`\``;

    const diagnosis = service.parseDiagnosisResponse(raw, mockTrace);
    expect(diagnosis.type).toBe('CODE');
    expect(diagnosis.origin).toBe('com.fawry.orders.OrderService.createOrder:142');
    expect(diagnosis.failingService).toBe('order-service');
    expect(diagnosis.problem).toContain('POST /api/orders failed with HTTP 500');
    expect(diagnosis.rootCause).toContain('Unchecked null supplier entity');
    expect(diagnosis.steps.length).toBe(2);
    expect(diagnosis.fixCode).toContain('SUPPLIER_NOT_FOUND');
  });

  it('should prioritize com.fawry.* frames and root exception in compact trace context', () => {
    const fawryTrace: Trace = {
      ...mockTrace,
      entries: [
        {
          id: 'f1',
          lineNumber: 44,
          endLineNumber: 49,
          hasTimestamp: true,
          level: 'ERROR',
          service: 'be-api',
          message: 'Unhandled exception for apiKey="secretToken"',
          rawLines: [
            'java.lang.RuntimeException: Wrapper failure',
            '\tat org.springframework.web.servlet.FrameworkServlet.service(FrameworkServlet.java:88)',
            '\tat com.fawry.be.service.SupplierService.loadSupplier(SupplierService.java:77)',
            'Caused by: com.fawry.be.exception.BusinessException: errorId=E-77 invalid state',
            '\tat com.fawry.be.dao.SupplierDao.findById(SupplierDao.java:31)',
          ],
          hasDuration: false,
          isSql: false,
          isHttp: false,
          callType: 'NONE',
          isNoise: false,
        },
      ],
    };

    const { systemPrompt, userPrompt } = service.buildDiagnosticPrompt(fawryTrace);
    expect(systemPrompt).toContain('### PROBLEM');
    expect(systemPrompt).toContain('### WHY');
    expect(systemPrompt).toContain('### HOW_TO_FIX');
    expect(userPrompt).toContain('com.fawry.be.service.SupplierService.loadSupplier');
    expect(userPrompt).toContain('BusinessException: errorId=E-77');
    expect(userPrompt).not.toContain('FrameworkServlet');
    expect(userPrompt).not.toContain('secretToken');
  });

  it('should parse 4 delimited sections (TYPE, ORIGIN, ROOT_CAUSE, STEPS)', () => {
    const raw = `### TYPE CODE

### ORIGIN
OrderService.createOrder:142 | order-service

### ROOT_CAUSE
Sequential iteration over order lines triggered 20 individual SQL select queries causing a 380ms bottleneck.

### STEPS
1. Use JOIN FETCH in OrderRepository to load items in one query.
2. Add @BatchSize annotation to the Order entity mapping.
3. Verify zero N+1 queries in automated integration test.`;

    const diagnosis = service.parseDiagnosisResponse(raw, mockTrace);
    expect(diagnosis.type).toBe('CODE');
    expect(diagnosis.origin).toBe('OrderService.createOrder:142');
    expect(diagnosis.failingService).toBe('order-service');
    expect(diagnosis.rootCause).toContain('Sequential iteration over order lines');
    expect(diagnosis.steps.length).toBe(3);
    expect(diagnosis.steps[0]).toContain('JOIN FETCH');
  });

  it('should gracefully fallback when raw response is not valid JSON', () => {
    const raw = 'Invalid response from model';
    const diagnosis = service.parseDiagnosisResponse(raw, mockTrace);
    expect(diagnosis.severity).toBe('critical');
    expect(diagnosis.failingService).toBe('order-service');
    expect(diagnosis.tldr).toContain('order-service');
    expect(diagnosis.rootCauseSteps.length).toBeGreaterThan(0);
  });

  it('should highlight technical tokens in explanation text', () => {
    const text = 'OrderService.createOrder (OrderService.java:142) returned HTTP 500 with +420ms delay.';
    const highlighted = service.highlightTechnicalTokens(text);
    expect(highlighted).toContain('<span dir="ltr" class="px-1.5 py-0.5 rounded');
    expect(highlighted).toContain('OrderService.java:142');
    expect(highlighted).toContain('HTTP 500');
    expect(highlighted).toContain('+420ms');
  });

  it('should cache diagnoses by traceId and retrieve them', () => {
    const diagnosis = service.parseDiagnosisResponse('{}', mockTrace);
    service.diagnosesCache.update((m) => new Map(m).set(mockTrace.traceId, diagnosis));

    expect(service.isTraceDiagnosed('trace-abc-123')).toBe(true);
    expect(service.isTraceDiagnosed('unknown-trace')).toBe(false);
    expect(service.getTraceDiagnosis('trace-abc-123')).toEqual(diagnosis);
  });

  it('should update config and persist changes', () => {
    service.updateConfig({ language: 'en', ollamaModel: 'llama3:8b' });
    expect(service.config().language).toBe('en');
    expect(service.config().ollamaModel).toBe('llama3:8b');
  });

  it('should sanitize input and append user and assistant messages on sendFollowUpMessage', async () => {
    service.activeTrace.set(mockTrace);
    service.currentDiagnosis.set({
      traceId: 'trace-abc-123',
      type: 'CODE',
      origin: 'OrderService:10',
      rootCause: 'N+1 query loop',
      steps: ['Batch queries'],
      severity: 'critical',
      tldr: 'N+1 query loop',
      failingService: 'order-service',
      codeOrigin: 'OrderService:10',
      errorOrBottleneckType: 'SQL Query Loop',
      rootCauseSteps: ['Batch queries'],
      fixExplanation: 'Batch queries using JOIN FETCH',
      fixCode: '',
      timestamp: Date.now(),
    });

    // Mock fetch for Ollama provider
    service.updateConfig({ provider: 'ollama' });
    const mockStreamResponse = new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            JSON.stringify({ message: { content: 'Confirming: This is indeed the root cause.' } }) + '\n'
          )
        );
        controller.close();
      },
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(mockStreamResponse, { status: 200, statusText: 'OK' })
    );

    // Follow-up question containing sensitive token that must be sanitized
    await service.sendFollowUpMessage('Is this secretKey="12345" the real issue?');

    expect(service.chatMessages().length).toBe(2);
    const userMsg = service.chatMessages()[0];
    const asstMsg = service.chatMessages()[1];

    expect(userMsg.role).toBe('user');
    // Secrets must be redacted
    expect(userMsg.content).not.toContain('12345');
    expect(userMsg.content).toContain('[REDACTED]');

    expect(asstMsg.role).toBe('assistant');
    expect(asstMsg.content).toContain('Confirming: This is indeed the root cause.');
    expect(asstMsg.isStreaming).toBe(false);

    fetchSpy.mockRestore();
  });

  it('should reset chat messages on resetChat', () => {
    service.chatMessages.set([
      { id: '1', role: 'user', content: 'test question', timestamp: Date.now() },
      { id: '2', role: 'assistant', content: 'test answer', timestamp: Date.now() },
    ]);
    expect(service.chatMessages().length).toBe(2);

    service.resetChat();
    expect(service.chatMessages().length).toBe(0);
  });

  it('should build formatted channel draft prompts and generate channel reply', async () => {
    service.activeTrace.set(mockTrace);
    service.currentDiagnosis.set({
      traceId: 'trace-abc-123',
      type: 'CODE',
      origin: 'OrderService:10',
      rootCause: 'N+1 query loop',
      steps: ['Batch queries'],
      severity: 'critical',
      tldr: 'N+1 query loop',
      failingService: 'order-service',
      codeOrigin: 'OrderService:10',
      errorOrBottleneckType: 'SQL Query Loop',
      rootCauseSteps: ['Batch queries'],
      fixExplanation: 'Batch queries using JOIN FETCH',
      fixCode: '',
      timestamp: Date.now(),
    });

    const diag = service.currentDiagnosis();
    const chatHistory = service.chatMessages();

    const teamsPrompt = service.buildChannelDraftPrompt('teams_slack', mockTrace, diag, chatHistory);
    expect(teamsPrompt.systemPrompt).toContain('Teams / Slack incident update');
    expect(teamsPrompt.userPrompt).toContain('trace-abc-123');

    const jiraPrompt = service.buildChannelDraftPrompt('jira_ticket', mockTrace, diag, chatHistory);
    expect(jiraPrompt.systemPrompt).toContain('Jira Issue / Bug Ticket comment');

    const emailPrompt = service.buildChannelDraftPrompt('email', mockTrace, diag, chatHistory);
    expect(emailPrompt.systemPrompt).toContain('formal engineering incident communication email');

    const prPrompt = service.buildChannelDraftPrompt('git_pr', mockTrace, diag, chatHistory);
    expect(prPrompt.systemPrompt).toContain('Git / GitHub / GitLab Pull Request');

    // Test generateChannelReply with Ollama mock
    service.updateConfig({ provider: 'ollama' });
    const mockDraftStream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            JSON.stringify({ message: { content: 'Drafted Teams reply text here.' } }) + '\n'
          )
        );
        controller.close();
      },
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(mockDraftStream, { status: 200, statusText: 'OK' })
    );

    await service.generateChannelReply('teams_slack');
    const draft = service.activeChannelDraft();
    expect(draft).toBeTruthy();
    expect(draft?.channel).toBe('teams_slack');
    expect(draft?.badge).toBe('Teams / Slack Draft');
    expect(draft?.content).toBe('Drafted Teams reply text here.');
    expect(draft?.isStreaming).toBe(false);

    service.clearChannelDraft();
    expect(service.activeChannelDraft()).toBeNull();

    fetchSpy.mockRestore();
  });
});
