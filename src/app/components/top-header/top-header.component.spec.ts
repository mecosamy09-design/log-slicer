import { ComponentFixture, TestBed } from '@angular/core/testing';
import { describe, expect, it, beforeEach } from 'vitest';
import { TopHeaderComponent } from './top-header.component';
import { LogAnalyzerService } from '../../services/log-analyzer.service';
import { I18nService } from '../../services/i18n.service';
import { ThemeService } from '../../services/theme.service';
import { AiExplainerService } from '../../services/ai-explainer.service';
import { CriticalIssuesRadarService } from '../../services/critical-issues-radar.service';
import { CriticalIssueRecord } from '../../models/critical-issue.model';

describe('TopHeaderComponent', () => {
  let component: TopHeaderComponent;
  let fixture: ComponentFixture<TopHeaderComponent>;
  let radar: CriticalIssuesRadarService;
  let theme: ThemeService;
  let analyzer: LogAnalyzerService;

  const mockRecord: CriticalIssueRecord = {
    issueId: 'iss-hdr-1',
    issueName: 'Connection Refused',
    fingerprint: 'fp-refused',
    exceptionType: 'ConnectException',
    timestamp: '2026-11-30T10:50:00.000Z',
    epochMs: 1764499800000,
    level: 'ERROR',
    service: 'inventory-service',
    traceId: 't-hdr-99',
    entryId: 'e-hdr-1',
    lineNumber: 105,
    firstSeenMs: 1764499800000,
    lastSeenMs: 1764499800000,
    occurrences: 1,
    sampleMessage: 'Connection refused',
    sanitizedMessage: 'Connection refused to backend',
    sanitizedPayload: 'ERROR Connection refused to backend',
    isRead: false,
  };

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [TopHeaderComponent],
      providers: [
        LogAnalyzerService,
        I18nService,
        ThemeService,
        AiExplainerService,
        CriticalIssuesRadarService,
      ],
    }).compileComponents();

    radar = TestBed.inject(CriticalIssuesRadarService);
    theme = TestBed.inject(ThemeService);
    analyzer = TestBed.inject(LogAnalyzerService);

    fixture = TestBed.createComponent(TopHeaderComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('creates the top header component', () => {
    expect(component).toBeTruthy();
  });

  it('toggles notification center popover', () => {
    expect(component.isNotificationCenterOpen()).toBe(false);
    component.toggleNotificationCenter();
    expect(component.isNotificationCenterOpen()).toBe(true);
    component.closeNotificationCenter();
    expect(component.isNotificationCenterOpen()).toBe(false);
  });

  it('displays unread notification count badge', () => {
    radar.ingestEntries(
      [
        {
          id: 'e-hdr-1',
          lineNumber: 105,
          endLineNumber: 105,
          hasTimestamp: true,
          level: 'ERROR',
          service: 'inventory-service',
          message: 'ConnectException: Connection refused to inventory:8080',
          rawLines: ['ConnectException: Connection refused to inventory:8080'],
          hasDuration: false,
          isSql: false,
          isHttp: false,
          callType: 'NONE',
          isNoise: false,
        },
      ],
      new Map()
    );

    fixture.detectChanges();
    expect(radar.unreadNotificationCount()).toBeGreaterThanOrEqual(1);

    const el = fixture.nativeElement as HTMLElement;
    const badge = el.querySelector('.notification-badge-dot');
    expect(badge).toBeTruthy();
    expect(badge?.textContent?.trim()).toBe(String(radar.unreadNotificationCount()));
  });

  it('opens issue from recorded file when clicked in notification center', () => {
    let inspectedRecord: CriticalIssueRecord | null = null;
    radar.inspectIssueFromFile = (rec) => {
      inspectedRecord = rec;
    };

    component.openIssueFromFile(mockRecord);
    expect(inspectedRecord).toBe(mockRecord);
    expect(component.isNotificationCenterOpen()).toBe(false);

    let openedId: string | null = null;
    radar.openIssueFromFile = (id: string) => {
      openedId = id;
      return null;
    };

    component.openIssueFromFile('iss-hdr-1');
    expect(openedId).toBe('iss-hdr-1');
  });

  it('triggers AI diagnosis from notification center', () => {
    let diagnosed = false;
    radar.diagnoseIssue = () => {
      diagnosed = true;
    };

    component.diagnoseIssue(mockRecord);
    expect(diagnosed).toBe(true);
    expect(component.isNotificationCenterOpen()).toBe(false);
  });

  it('marks all as read and clears issues file from notification center actions', () => {
    let marked = false;
    let cleared = false;
    radar.markAllAsRead = () => { marked = true; };
    radar.clearAll = () => { cleared = true; };

    component.markAllAsRead();
    expect(marked).toBe(true);

    component.clearAllIssues();
    expect(cleared).toBe(true);
  });
});
