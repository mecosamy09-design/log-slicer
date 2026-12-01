import { TestBed } from '@angular/core/testing';
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { LiveLogStreamService } from './live-log-stream.service';
import { LogAnalyzerService } from './log-analyzer.service';
import { CriticalIssuesRadarService } from './critical-issues-radar.service';

describe('LiveLogStreamService', () => {
  let service: LiveLogStreamService;
  let analyzer: LogAnalyzerService;
  let radar: CriticalIssuesRadarService;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [LiveLogStreamService, LogAnalyzerService, CriticalIssuesRadarService],
    });
    service = TestBed.inject(LiveLogStreamService);
    analyzer = TestBed.inject(LogAnalyzerService);
    radar = TestBed.inject(CriticalIssuesRadarService);
  });

  afterEach(() => {
    service.disconnect();
    analyzer.endLiveStreamSession();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('initializes with disconnected status and 0 lines received', () => {
    expect(service.status()).toBe('disconnected');
    expect(service.linesReceived()).toBe(0);
    expect(service.bytesReceived()).toBe(0);
    expect(service.isSimulating()).toBe(false);
  });

  it('validates empty URL gracefully', () => {
    service.connect('', 'auto');
    expect(service.status()).toBe('disconnected');
    expect(service.lastError()).toContain('Enter a WebSocket or SSE URL');
  });

  it('pushes chunks and counts lines correctly', () => {
    const lines = [
      '2026-11-30 10:00:00.100 INFO [svc,t-1,a-1,worker-1] Starting task',
      '2026-11-30 10:00:00.200 ERROR [svc,t-1,a-1,worker-1] Task failed with NullPointerException',
    ].join('\n') + '\n';

    service.pushChunk(lines);
    expect(service.linesReceived()).toBe(2);
    expect(service.bytesReceived()).toBe(lines.length);
    expect(service.status()).toBe('connected');
  });

  it('supports pause and resume toggling', () => {
    service.pushChunk('2026-11-30 10:00:00.100 INFO [svc] Started\n');
    expect(service.status()).toBe('connected');

    service.togglePause();
    expect(service.status()).toBe('paused');

    // Chunks arriving while paused should not increase lines received
    service.pushChunk('2026-11-30 10:00:00.200 INFO [svc] Ignored while paused\n');
    expect(service.linesReceived()).toBe(1);

    service.togglePause();
    expect(service.status()).toBe('connected');
  });

  it('orders live feed rows newest-first and keeps multiline stack traces grouped', () => {
    const lines = [
      '2026-11-30 10:00:00.100 INFO [svc,t-1,a-1,worker-1] First event',
      '2026-11-30 10:00:00.300 INFO [svc,t-1,a-1,worker-1] Third event A',
      '2026-11-30 10:00:00.300 INFO [svc,t-1,a-1,worker-1] Third event B',
      '2026-11-30 10:00:00.200 ERROR [svc,t-1,a-1,worker-1] Boom',
      '\tat com.example.Service.run(Service.java:42)',
      'Caused by: java.lang.IllegalStateException: broken',
    ].join('\n') + '\n';

    service.pushChunk(lines);

    const rows = service.liveEntries();
    expect(rows.map((row) => row.message)).toEqual([
      '2026-11-30 10:00:00.300 INFO [svc,t-1,a-1,worker-1] Third event B',
      '2026-11-30 10:00:00.300 INFO [svc,t-1,a-1,worker-1] Third event A',
      '2026-11-30 10:00:00.200 ERROR [svc,t-1,a-1,worker-1] Boom',
      '2026-11-30 10:00:00.100 INFO [svc,t-1,a-1,worker-1] First event',
    ]);
    expect(rows[2].rawLines.length).toBe(3);
    expect(rows[2].level).toBe('ERROR');
  });

  it('moves the batch highlight only when the new session delivers logs', () => {
    service.pushChunk('2026-11-30 10:00:00.100 INFO [svc] First batch\n');

    const firstBatch = service.streamBatchId();
    expect(firstBatch).toBeGreaterThan(0);
    expect(service.highlightedBatchId()).toBe(firstBatch);
    expect(service.isRowNew(service.liveEntries()[0])).toBe(true);

    // Reconnect with no logs: current batch advances, highlight stays put.
    service.beginStreamBatch();
    expect(service.streamBatchId()).toBe(firstBatch + 1);
    expect(service.highlightedBatchId()).toBe(firstBatch);
    expect(service.liveEntries()[0].batchId).toBe(firstBatch);
    expect(service.isRowNew(service.liveEntries()[0])).toBe(true);
    expect(service.currentBatchCount()).toBe(1);

    // A new log arrives in the new batch: highlight moves and older row clears.
    service.pushChunk('2026-11-30 10:00:01.100 INFO [svc] Second batch\n');
    const rows = service.liveEntries();
    expect(service.highlightedBatchId()).toBe(firstBatch + 1);
    expect(rows[0].message).toContain('Second batch');
    expect(rows[0].batchId).toBe(firstBatch + 1);
    expect(service.isRowNew(rows[0])).toBe(true);
    expect(service.isRowNew(rows[1])).toBe(false);
    expect(service.currentBatchCount()).toBe(1);
  });

  it('keeps the previous highlight when connecting without receiving logs', () => {
    const sockets: FakeWebSocket[] = [];
    vi.stubGlobal(
      'WebSocket',
      class extends FakeWebSocket {
        constructor(url: string) {
          super(url);
          sockets.push(this);
        }
      } as unknown as typeof WebSocket
    );

    service.pushChunk('2026-11-30 10:00:00.100 INFO [svc] Existing highlighted row\n');
    const highlighted = service.highlightedBatchId();
    const previousBatch = service.streamBatchId();

    service.connect('ws://localhost:9090/reconnect', 'websocket');

    expect(service.streamBatchId()).toBe(previousBatch + 1);
    expect(service.highlightedBatchId()).toBe(highlighted);
    expect(service.liveEntries()[0].batchId).toBe(previousBatch);
    expect(service.isRowNew(service.liveEntries()[0])).toBe(true);
  });

  it('stamps parsed live trace rows with batch highlights as logs arrive', async () => {
    vi.useFakeTimers();
    service.pushChunk(
      '2026-11-30 10:00:00.100 INFO [svc,t-1,a-1,worker-1] First parsed event\n' +
        '2026-11-30 10:00:00.300 INFO [svc,t-1,a-1,worker-1] Second parsed event\n'
    );
    await vi.advanceTimersByTimeAsync(1000);

    const firstEntries = analyzer.liveStreamEntries();
    expect(firstEntries.length).toBe(2);
    expect(firstEntries[0].message).toContain('Second parsed event');
    expect(analyzer.isLiveEntryHighlighted(firstEntries[0])).toBe(true);
    expect(analyzer.isLiveEntryHighlighted(firstEntries[1])).toBe(true);

    // Reconnect with no logs keeps the previous parsed rows highlighted.
    service.beginStreamBatch();
    await vi.advanceTimersByTimeAsync(1000);
    expect(analyzer.isLiveEntryHighlighted(firstEntries[0])).toBe(true);

    service.pushChunk('2026-11-30 10:00:01.300 INFO [svc,t-1,a-1,worker-1] Third parsed event\n');
    await vi.advanceTimersByTimeAsync(1000);

    const nextEntries = analyzer.liveStreamEntries();
    expect(nextEntries[0].message).toContain('Third parsed event');
    expect(analyzer.isLiveEntryHighlighted(nextEntries[0])).toBe(true);
    const previous = nextEntries.find((entry) => entry.message.includes('Second parsed event'));
    expect(previous).toBeTruthy();
    expect(analyzer.isLiveEntryHighlighted(previous!)).toBe(false);
  });

  it('disconnects and resets streaming session', () => {
    service.pushChunk('2026-11-30 10:00:00.100 INFO [svc] Started\n');
    expect(service.status()).toBe('connected');

    service.disconnect();
    expect(service.status()).toBe('disconnected');
    expect(service.isSimulating()).toBe(false);
  });

  it('runs simulation stream and increments lines received', async () => {
    service.startSimulation();
    expect(service.isSimulating()).toBe(true);
    expect(service.status()).toBe('connected');
    expect(service.linesReceived()).toBeGreaterThanOrEqual(3);

    service.stopSimulation();
    expect(service.isSimulating()).toBe(false);
  });

  it('connects through a native WebSocket and records problem lines into issuesFile', async () => {
    vi.useFakeTimers();
    const sockets: FakeWebSocket[] = [];
    vi.stubGlobal(
      'WebSocket',
      class extends FakeWebSocket {
        constructor(url: string) {
          super(url);
          sockets.push(this);
        }
      } as unknown as typeof WebSocket
    );

    service.connect('ws://localhost:9090/live', 'websocket');
    expect(service.effectiveTransport()).toBe('websocket');
    expect(service.status()).toBe('connecting');

    const socket = sockets[0];
    socket.onopen?.({} as Event);
    expect(service.status()).toBe('connected');

    socket.emit(
      '2026-11-30 10:50:01.890 ERROR [order-service,t-live-901,async-2,order-worker-1] java.sql.SQLTransientConnectionException: HikariPool-1 - Connection is not available, request timed out after 5000ms\n'
    );
    expect(service.linesReceived()).toBe(1);

    await vi.advanceTimersByTimeAsync(1000);

    expect(radar.issuesFile().length).toBe(1);
    expect(radar.issuesFile()[0].issueName.length).toBeGreaterThan(0);
    expect(radar.unreadNotificationCount()).toBe(1);
    expect(radar.activeNotifications()[0].issueTitle).toBe(radar.issuesFile()[0].issueName);
  });

  it('ignores stale WebSocket close events after a reconnect', () => {
    const sockets: FakeWebSocket[] = [];
    vi.stubGlobal(
      'WebSocket',
      class extends FakeWebSocket {
        constructor(url: string) {
          super(url);
          sockets.push(this);
        }
      } as unknown as typeof WebSocket
    );

    service.connect('ws://localhost:9090/first', 'websocket');
    service.connect('ws://localhost:9090/second', 'websocket');

    sockets[0].onclose?.({} as CloseEvent);
    expect(service.status()).toBe('connecting');

    sockets[1].onopen?.({} as Event);
    expect(service.status()).toBe('connected');
  });

  it('streams http(s) chunked logs and flushes the final unterminated line', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            '2026-11-30 10:00:00.100 INFO [svc] Started\n2026-11-30 10:00:00.200 INFO [svc] Done'
          )
        );
        controller.close();
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(body, { status: 200, headers: { 'content-type': 'text/plain' } })
      )
    );

    service.connect('https://example.com/live.log', 'http');

    await vi.waitFor(() => {
      expect(service.linesReceived()).toBe(2);
    });

    expect(service.bytesReceived()).toBeGreaterThan(0);
    expect(service.status()).toBe('disconnected');
  });

  it('records fresh problems after the live stream is cleared', async () => {
    vi.useFakeTimers();
    service.pushChunk(
      '2026-11-30 10:50:01.890 ERROR [order-service,t-live-901,async-2,order-worker-1] java.sql.SQLTransientConnectionException: first failure\n'
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(radar.issuesFile().length).toBe(1);

    service.clearStream();
    service.pushChunk(
      '2026-11-30 10:50:05.890 ERROR [payment-service,t-live-902,async-2,payment-worker-1] java.net.ConnectException: second failure\n'
    );
    await vi.advanceTimersByTimeAsync(1000);

    expect(radar.issuesFile().length).toBe(2);
  });
});

class FakeWebSocket {
  binaryType = 'blob';
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;

  constructor(public url: string) {}

  close(): void {
    this.onclose?.({} as CloseEvent);
  }

  emit(data: string): void {
    this.onmessage?.({ data } as MessageEvent);
  }
}
