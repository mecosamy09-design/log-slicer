import { ComponentFixture, TestBed } from '@angular/core/testing';
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { LiveStreamBarComponent } from './live-stream-bar.component';
import { LiveLogStreamService } from '../../services/live-log-stream.service';
import { CriticalIssuesRadarService } from '../../services/critical-issues-radar.service';
import { LogAnalyzerService } from '../../services/log-analyzer.service';
import { I18nService } from '../../services/i18n.service';

describe('LiveStreamBarComponent', () => {
  let component: LiveStreamBarComponent;
  let fixture: ComponentFixture<LiveStreamBarComponent>;
  let live: LiveLogStreamService;
  let radar: CriticalIssuesRadarService;
  let analyzer: LogAnalyzerService;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [LiveStreamBarComponent],
      providers: [
        LiveLogStreamService,
        CriticalIssuesRadarService,
        LogAnalyzerService,
        I18nService,
      ],
    }).compileComponents();

    live = TestBed.inject(LiveLogStreamService);
    radar = TestBed.inject(CriticalIssuesRadarService);
    analyzer = TestBed.inject(LogAnalyzerService);

    fixture = TestBed.createComponent(LiveStreamBarComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  afterEach(() => {
    live.disconnect();
  });

  it('creates the live stream bar component', () => {
    expect(component).toBeTruthy();
  });

  it('toggles expansion state', () => {
    expect(component.expanded()).toBe(false);
    component.toggleExpanded();
    expect(component.expanded()).toBe(true);
    component.toggleExpanded();
    expect(component.expanded()).toBe(false);
  });

  it('connects to live stream URL and initiates session', () => {
    component.urlDraft.set('ws://localhost:9090/ws');
    component.transportDraft.set('websocket');
    component.connect();

    expect(live.endpointUrl()).toBe('ws://localhost:9090/ws');
    expect(live.transport()).toBe('websocket');
    expect(analyzer.liveStreamActive()).toBe(true);
  });

  it('supports pause and resume', () => {
    live.pushChunk('2026-11-30 10:00:00.100 INFO [svc] Started\n');
    expect(live.status()).toBe('connected');

    component.togglePause();
    expect(live.status()).toBe('paused');

    component.togglePause();
    expect(live.status()).toBe('connected');
  });

  it('starts simulated feed on simulation action', () => {
    component.startSimulation();
    expect(live.isSimulating()).toBe(true);
    expect(live.status()).toBe('connected');
    expect(live.linesReceived()).toBeGreaterThan(0);
  });

  it('triggers download and clear actions on radar service', () => {
    let jsonlDownloaded = false;
    let logDownloaded = false;
    let cleared = false;

    radar.downloadIssuesJsonl = () => { jsonlDownloaded = true; };
    radar.downloadIssuesLog = () => { logDownloaded = true; };
    radar.clearAll = () => { cleared = true; };

    component.downloadIssuesJsonl();
    expect(jsonlDownloaded).toBe(true);

    component.downloadIssuesLog();
    expect(logDownloaded).toBe(true);

    component.clearIssues();
    expect(cleared).toBe(true);
  });

  it('clears URL and live stream on clearUrl action', () => {
    component.urlDraft.set('https://example.com/stream');
    live.pushChunk('line1\nline2\n');
    expect(live.linesReceived()).toBe(2);

    component.clearUrl();
    expect(component.urlDraft()).toBe('');
    expect(live.linesReceived()).toBe(0);
  });
});
