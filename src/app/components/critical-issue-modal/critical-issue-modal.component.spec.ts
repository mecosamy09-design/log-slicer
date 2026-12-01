import { ComponentFixture, TestBed } from '@angular/core/testing';
import { describe, expect, it, beforeEach } from 'vitest';
import { CriticalIssueModalComponent } from './critical-issue-modal.component';
import { CriticalIssuesRadarService } from '../../services/critical-issues-radar.service';
import { LogAnalyzerService } from '../../services/log-analyzer.service';
import { I18nService } from '../../services/i18n.service';
import { AiExplainerService } from '../../services/ai-explainer.service';
import { CriticalIssueRecord } from '../../models/critical-issue.model';

describe('CriticalIssueModalComponent', () => {
  let component: CriticalIssueModalComponent;
  let fixture: ComponentFixture<CriticalIssueModalComponent>;
  let radar: CriticalIssuesRadarService;
  let ai: AiExplainerService;

  const mockRecord: CriticalIssueRecord = {
    issueId: 'iss-test-1',
    issueName: 'HikariPool-1 Connection Timeout',
    fingerprint: 'fp-hikari',
    exceptionType: 'SQLTransientConnectionException',
    timestamp: '2026-11-30T10:50:00.000Z',
    epochMs: 1764499800000,
    level: 'ERROR',
    service: 'order-service',
    traceId: 'trace-test-123',
    threadName: 'http-nio-8080-exec-1',
    entryId: 'entry-123',
    lineNumber: 42,
    sourceFile: 'live-stream.log',
    firstSeenMs: 1764499800000,
    lastSeenMs: 1764499800000,
    occurrences: 2,
    sampleMessage: 'HikariPool-1 - Connection is not available, request timed out after 30000ms',
    sanitizedMessage: 'HikariPool-1 - Connection is not available, request timed out after 30000ms',
    stackTrace: 'java.sql.SQLTransientConnectionException: Connection is not available',
    sanitizedPayload: '2026-11-30 [ERROR] HikariPool-1 Connection is not available',
    isRead: true,
  };

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [CriticalIssueModalComponent],
      providers: [
        CriticalIssuesRadarService,
        LogAnalyzerService,
        I18nService,
        AiExplainerService,
      ],
    }).compileComponents();

    radar = TestBed.inject(CriticalIssuesRadarService);
    ai = TestBed.inject(AiExplainerService);
    radar.activeInspectorRecord.set(mockRecord);

    fixture = TestBed.createComponent(CriticalIssueModalComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('creates the critical issue modal component', () => {
    expect(component).toBeTruthy();
  });

  it('renders issue details correctly', () => {
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('HikariPool-1 Connection Timeout');
    expect(el.textContent).toContain('order-service');
    expect(el.textContent).toContain('42');
  });

  it('triggers AI diagnosis when clicking diagnoseWithAi', () => {
    let diagnosed = false;
    radar.diagnoseIssue = () => {
      diagnosed = true;
    };

    component.diagnoseWithAi();
    expect(diagnosed).toBe(true);
    expect(radar.activeInspectorRecord()).toBeNull();
  });

  it('closes inspector when close() is called', () => {
    component.close();
    expect(radar.activeInspectorRecord()).toBeNull();
  });
});
