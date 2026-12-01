import { Injectable, computed, inject, signal } from '@angular/core';
import { LiveStreamStatus, LiveStreamTransport } from '../models/critical-issue.model';
import { LiveStreamRow, LogLevel } from '../models/log-entry.model';
import { compareNewestFirst, sortNewestFirst } from '../utils/live-stream-order';
import { LogAnalyzerService } from './log-analyzer.service';

const LIVE_FILE_ID = 'live-stream-feed';
const LIVE_FILE_NAME = 'live-stream.log';
const LIVE_DEFAULTS_KEY = 'logslicer_live_stream_defaults';

interface LiveStreamDefaults {
  url: string;
  transport: LiveStreamTransport;
}

const DEFAULT_LIVE_DEFAULTS: LiveStreamDefaults = {
  url: '',
  transport: 'auto',
};

const SAMPLE_SIMULATED_LOGS: string[] = [
  '2026-11-30 10:50:01.100 INFO  [api-gateway,t-live-901,async-1,http-nio-8080-exec-1] GET /api/v1/orders/10042 [supplierId=sup-881, beId=BE-401] - Received request',
  '2026-11-30 10:50:01.145 DEBUG [api-gateway,t-live-901,async-1,http-nio-8080-exec-1] Forwarding downstream to order-service [traceId=t-live-901]',
  '2026-11-30 10:50:01.210 INFO  [order-service,t-live-901,async-2,order-worker-1] Validating order items for customer cust-7729 [supplierId=sup-881]',
  '2026-11-30 10:50:01.320 WARN  [order-service,t-live-901,async-2,order-worker-1] HikariPool-1 - Connection pool exhausted, waiting for connection timeout=5000ms',
  '2026-11-30 10:50:01.890 ERROR [order-service,t-live-901,async-2,order-worker-1] java.sql.SQLTransientConnectionException: HikariPool-1 - Connection is not available, request timed out after 5000ms\n\tat com.zaxxer.hikari.pool.HikariPool.getConnection(HikariPool.java:213)\n\tat org.springframework.jdbc.datasource.DataSourceUtils.getConnection(DataSourceUtils.java:78)',
  '2026-11-30 10:50:02.100 INFO  [inventory-service,t-live-902,async-3,http-nio-8081-exec-2] Stock check initiated for sku=SKU-9921, quantity=4 [beId=BE-401]',
  '2026-11-30 10:50:02.350 INFO  [inventory-service,t-live-902,async-3,http-nio-8081-exec-2] Stock verified available for sku=SKU-9921',
  '2026-11-30 10:50:02.600 INFO  [payment-service,t-live-903,async-4,http-nio-8082-exec-1] Processing payment authorization for amount=142.50 USD [traceId=t-live-903]',
  '2026-11-30 10:50:03.110 ERROR [payment-service,t-live-903,async-4,http-nio-8082-exec-1] java.net.ConnectException: Connection refused to payment-gateway:8443 (broker unavailable)\n\tat java.net.PlainSocketImpl.socketConnect(Native Method)\n\tat java.net.AbstractPlainSocketImpl.doConnect(AbstractPlainSocketImpl.java:350)\n\tat java.net.Socket.connect(Socket.java:603)',
  '2026-11-30 10:50:03.450 WARN  [payment-service,t-live-903,async-4,http-nio-8082-exec-1] CircuitBreaker "paymentGateway" status failed, transitioning to OPEN state',
  '2026-11-30 10:50:04.010 INFO  [api-gateway,t-live-904,async-5,http-nio-8080-exec-3] GET /health - Status 200 OK',
  '2026-11-30 10:50:04.220 ERROR [b2b-product-api,t-live-905,async-6,http-nio-8083-exec-4] java.lang.NullPointerException: Cannot invoke "String.trim()" because "beId" is null\n\tat com.company.b2b.service.ProductCatalogService.lookupBySupplier(ProductCatalogService.java:142)\n\tat com.company.b2b.controller.ProductController.listProducts(ProductController.java:55)',
];

@Injectable({ providedIn: 'root' })
export class LiveLogStreamService {
  private readonly analyzer = inject(LogAnalyzerService);

  readonly status = signal<LiveStreamStatus>('disconnected');
  readonly transport = signal<LiveStreamTransport>('auto');
  readonly effectiveTransport = signal<'websocket' | 'sse' | 'http'>('sse');
  readonly endpointUrl = signal<string>('');
  readonly lastError = signal<string | null>(null);
  readonly linesReceived = signal<number>(0);
  readonly bytesReceived = signal<number>(0);
  readonly isSimulating = signal<boolean>(false);

  // Persisted connection defaults used by the live stream bar
  private readonly persistedDefaults = this.loadLiveDefaults();
  readonly defaultEndpointUrl = signal<string>(this.persistedDefaults.url);
  readonly defaultTransport = signal<LiveStreamTransport>(this.persistedDefaults.transport);

  // Batch state is owned by the analyzer so trace rows and the live feed agree.
  readonly streamBatchId = this.analyzer.streamBatchId;
  readonly highlightedStreamBatchId = this.analyzer.highlightedStreamBatchId;
  readonly highlightedBatchId = this.highlightedStreamBatchId;

  /** Newest-first live rows; multiline stack traces stay grouped as one row. */
  readonly liveEntries = signal<LiveStreamRow[]>([]);
  readonly currentBatchCount = computed(() => {
    const batchId = this.highlightedBatchId();
    if (batchId <= 0) return 0;
    return this.liveEntries().reduce((count, row) => count + (row.batchId === batchId ? 1 : 0), 0);
  });

  private readonly rowById = new Map<string, LiveStreamRow>();
  private activeRow: LiveStreamRow | null = null;
  private rowCounter = 0;
  private streamLineCounter = 0;

  private socket: WebSocket | null = null;
  private eventSource: EventSource | null = null;
  private abortController: AbortController | null = null;
  private simTimer: ReturnType<typeof setInterval> | null = null;
  private simIndex = 0;
  private paused = false;
  private pendingChunk = '';
  private sseBuffer = '';

  private loadLiveDefaults(): LiveStreamDefaults {
    if (typeof window === 'undefined' || !window.localStorage) {
      return { ...DEFAULT_LIVE_DEFAULTS };
    }
    try {
      const raw = localStorage.getItem(LIVE_DEFAULTS_KEY);
      if (!raw) return { ...DEFAULT_LIVE_DEFAULTS };
      const parsed = JSON.parse(raw) as Partial<LiveStreamDefaults>;
      const transport: LiveStreamTransport = ['auto', 'websocket', 'sse', 'http'].includes(
        parsed.transport as string,
      )
        ? (parsed.transport as LiveStreamTransport)
        : 'auto';
      return {
        url: typeof parsed.url === 'string' ? parsed.url : '',
        transport,
      };
    } catch {
      return { ...DEFAULT_LIVE_DEFAULTS };
    }
  }

  setDefaultEndpointUrl(url: string): void {
    this.defaultEndpointUrl.set(url.trim());
    this.persistLiveDefaults();
  }

  setDefaultTransport(transport: LiveStreamTransport): void {
    this.defaultTransport.set(transport);
    this.persistLiveDefaults();
  }

  resetLiveDefaults(): void {
    this.defaultEndpointUrl.set(DEFAULT_LIVE_DEFAULTS.url);
    this.defaultTransport.set(DEFAULT_LIVE_DEFAULTS.transport);
    this.persistLiveDefaults();
  }

  private persistLiveDefaults(): void {
    if (typeof window === 'undefined' || !window.localStorage) return;
    try {
      localStorage.setItem(
        LIVE_DEFAULTS_KEY,
        JSON.stringify({
          url: this.defaultEndpointUrl(),
          transport: this.defaultTransport(),
        }),
      );
    } catch {
      // Local storage can be unavailable in sandboxed contexts.
    }
  }

  connect(url: string, transport: LiveStreamTransport = 'auto'): void {
    this.disconnect();
    const trimmed = url.trim();
    if (!trimmed) {
      this.lastError.set('Enter a WebSocket or SSE URL (e.g. ws://... or https://...).');
      return;
    }

    this.beginStreamBatch();
    this.endpointUrl.set(trimmed);
    this.transport.set(transport);
    this.status.set('connecting');
    this.lastError.set(null);
    this.analyzer.beginLiveStreamSession();

    // Determine effective transport
    let resolvedTransport: 'websocket' | 'sse' | 'http' = 'http';
    if (transport === 'websocket' || trimmed.startsWith('ws://') || trimmed.startsWith('wss://')) {
      resolvedTransport = 'websocket';
    } else if (transport === 'sse') {
      resolvedTransport = 'sse';
    } else {
      // http:// or https://: use streaming fetch with EventSource fallback
      resolvedTransport = 'http';
    }
    this.effectiveTransport.set(resolvedTransport);

    try {
      if (resolvedTransport === 'websocket') {
        const wsUrl = this.toWebSocketUrl(trimmed);

        const ws = new WebSocket(wsUrl);
        ws.binaryType = 'arraybuffer';
        this.socket = ws;

        ws.onopen = () => {
          if (this.socket !== ws) return;
          this.status.set('connected');
          this.lastError.set(null);
        };
        ws.onerror = () => {
          if (this.socket !== ws) return;
          this.status.set('error');
          this.lastError.set(
            `WebSocket connection to ${wsUrl} failed. Verify the WebSocket endpoint is active.`,
          );
        };
        ws.onclose = () => {
          if (this.socket !== ws) return;
          this.socket = null;
          if (this.status() !== 'error' && this.status() !== 'disconnected') {
            this.status.set('disconnected');
          }
        };
        ws.onmessage = (ev) => {
          if (this.socket !== ws) return;
          this.handleSocketPayload(ev.data);
        };
      } else if (resolvedTransport === 'sse') {
        this.connectEventSource(trimmed);
      } else {
        // HTTP Stream (Fetch with ReadableStream)
        this.connectHttpStream(trimmed);
      }
    } catch (err) {
      this.status.set('error');
      this.lastError.set(err instanceof Error ? err.message : String(err));
    }
  }

  private toWebSocketUrl(url: string): string {
    if (url.startsWith('ws://') || url.startsWith('wss://')) return url;
    if (url.startsWith('https://')) return url.replace(/^https:\/\//, 'wss://');
    if (url.startsWith('http://')) return url.replace(/^http:\/\//, 'ws://');
    return `ws://${url}`;
  }

  private handleSocketPayload(data: unknown): void {
    if (typeof data === 'string') {
      this.handlePayload(data);
    } else if (data instanceof ArrayBuffer) {
      this.handlePayload(new TextDecoder('utf-8').decode(data));
    } else if (typeof Blob !== 'undefined' && data instanceof Blob) {
      void data.text().then((text) => this.handlePayload(text));
    } else if (data != null) {
      this.handlePayload(String(data));
    }
  }

  private connectEventSource(url: string): void {
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
    const source = new EventSource(url);
    this.eventSource = source;
    source.onopen = () => {
      if (this.eventSource !== source) return;
      this.status.set('connected');
      this.lastError.set(null);
    };
    source.onerror = () => {
      if (this.eventSource !== source) return;
      this.status.set('error');
      this.lastError.set(
        `Stream/CORS error connecting to ${url}. Ensure the endpoint is reachable and CORS headers (Access-Control-Allow-Origin: *) are configured.`,
      );
    };
    source.onmessage = (ev) => {
      if (this.eventSource !== source) return;
      this.handlePayload(String(ev.data ?? ''));
    };
    source.addEventListener('log', (ev) => {
      if (this.eventSource !== source) return;
      const custom = ev as MessageEvent;
      this.handlePayload(String(custom.data ?? ''));
    });
    source.addEventListener('entry', (ev) => {
      if (this.eventSource !== source) return;
      const custom = ev as MessageEvent;
      this.handlePayload(String(custom.data ?? ''));
    });
  }

  private async connectHttpStream(url: string): Promise<void> {
    const controller = new AbortController();
    this.abortController = controller;

    try {
      const response = await fetch(url, {
        signal: controller.signal,
        headers: {
          Accept: 'text/event-stream, application/x-ndjson, text/plain, */*',
        },
      });

      if (!response.ok) {
        throw new Error(
          `HTTP stream returned status ${response.status} (${response.statusText || 'Error'})`,
        );
      }

      if (!response.body) {
        throw new Error('ReadableStream body not supported on response');
      }

      this.status.set('connected');
      this.lastError.set(null);

      const contentType = response.headers.get('content-type') || '';
      const isSseStream = contentType.includes('text/event-stream');
      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');

      while (true) {
        const { done, value } = await reader.read();
        if (done || controller.signal.aborted) break;
        if (value) {
          const text = decoder.decode(value, { stream: true });
          if (isSseStream) {
            this.handleSseText(text);
          } else {
            this.handlePayload(text);
          }
        }
      }

      if (!controller.signal.aborted) {
        if (isSseStream) {
          this.flushSseBuffer();
        } else {
          this.flushPendingLine();
        }
        if (this.status() === 'connected') {
          this.status.set('disconnected');
        }
      }
    } catch (err: unknown) {
      if (controller.signal.aborted) return;
      // Fallback to EventSource if streaming fetch was blocked by CORS or server is an SSE endpoint
      try {
        this.connectEventSource(url);
      } catch {
        this.status.set('error');
        const msg = err instanceof Error ? err.message : String(err);
        const isCors = msg.includes('Failed to fetch') || msg.includes('NetworkError');
        this.lastError.set(
          isCors
            ? `Stream/CORS error connecting to ${url}. Ensure the endpoint is reachable and CORS headers (Access-Control-Allow-Origin: *) are enabled.`
            : `Stream error: ${msg}`,
        );
      }
    }
  }

  /**
   * Converts Server-Sent Events framing (`data: ...` blocks) received through
   * streaming fetch into plain log lines before they reach the parser.
   */
  private handleSseText(text: string): void {
    this.sseBuffer += text.replace(/\r\n/g, '\n');
    const blocks = this.sseBuffer.split('\n\n');
    this.sseBuffer = blocks.pop() ?? '';
    for (const block of blocks) {
      this.processSseBlock(block);
    }
  }

  private flushSseBuffer(): void {
    if (this.sseBuffer.trim()) {
      this.processSseBlock(this.sseBuffer);
    }
    this.sseBuffer = '';
  }

  private processSseBlock(block: string): void {
    const dataLines: string[] = [];
    for (const line of block.split('\n')) {
      if (!line.startsWith('data:')) continue;
      dataLines.push(line.slice(5).replace(/^ /, ''));
    }
    if (dataLines.length > 0) {
      this.handlePayload(dataLines.join('\n') + '\n');
    }
  }

  private flushPendingLine(): void {
    const line = this.pendingChunk.trim();
    this.pendingChunk = '';
    if (line) {
      this.linesReceived.update((n) => n + 1);
      this.appendFeedLines([line]);
      this.analyzer.appendLiveStreamLines([line]);
    }
  }

  /** Starts a fresh Connect / Reconnect batch without moving the highlight yet. */
  beginStreamBatch(): number {
    return this.analyzer.beginLiveStreamBatch();
  }

  /** O(1) row lookup for virtual-scroll and inspector integrations. */
  getLiveRow(rowId: string): LiveStreamRow | undefined {
    return this.rowById.get(rowId);
  }

  isRowNew(row: LiveStreamRow): boolean {
    const batchId = this.highlightedBatchId();
    return batchId > 0 && row.batchId === batchId;
  }

  trackByRowId(_index: number, row: LiveStreamRow): string {
    return row.id;
  }

  clearStream(): void {
    this.linesReceived.set(0);
    this.bytesReceived.set(0);
    this.lastError.set(null);
    this.pendingChunk = '';
    this.sseBuffer = '';
    this.activeRow = null;
    this.rowById.clear();
    this.rowCounter = 0;
    this.streamLineCounter = 0;
    this.liveEntries.set([]);
    this.analyzer.clearLiveStreamContent();
  }

  disconnect(): void {
    if (this.socket) {
      try {
        this.socket.close();
      } catch {}
      this.socket = null;
    }
    if (this.eventSource) {
      try {
        this.eventSource.close();
      } catch {}
      this.eventSource = null;
    }
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.stopSimulation();
    this.status.set('disconnected');
    this.paused = false;
    this.pendingChunk = '';
    this.sseBuffer = '';
    this.activeRow = null;
  }

  togglePause(): void {
    if (this.status() !== 'connected' && this.status() !== 'paused') return;
    this.paused = !this.paused;
    this.status.set(this.paused ? 'paused' : 'connected');
  }

  /** Start a realistic simulated live microservice log stream. */
  startSimulation(): void {
    this.disconnect();
    this.isSimulating.set(true);
    this.status.set('connected');
    this.transport.set('auto');
    this.effectiveTransport.set('sse');
    this.endpointUrl.set('simulated://live-stream-feed');
    this.lastError.set(null);
    this.beginStreamBatch();
    this.analyzer.beginLiveStreamSession();

    // Push initial 3 logs immediately
    const initialBatch = SAMPLE_SIMULATED_LOGS.slice(0, 3).join('\n') + '\n';
    this.simIndex = 3;
    this.pushChunk(initialBatch);

    // Then stream entries periodically every 800ms
    this.simTimer = setInterval(() => {
      if (this.paused) return;
      const log = SAMPLE_SIMULATED_LOGS[this.simIndex % SAMPLE_SIMULATED_LOGS.length];
      this.simIndex++;
      this.pushChunk(log + '\n');
    }, 850);
  }

  stopSimulation(): void {
    if (this.simTimer) {
      clearInterval(this.simTimer);
      this.simTimer = null;
    }
    this.isSimulating.set(false);
  }

  /** Inject text chunks (file tail simulation or manual paste). */
  pushChunk(text: string): void {
    if (!text) return;
    if (this.status() === 'disconnected' || this.status() === 'error') {
      this.beginStreamBatch();
      this.status.set('connected');
      this.analyzer.beginLiveStreamSession();
    }
    this.handlePayload(text);
  }

  private handlePayload(data: string): void {
    if (this.paused) return;
    this.bytesReceived.update((b) => b + data.length);
    const merged = this.pendingChunk + data;
    const parts = merged.split(/\r?\n/);
    this.pendingChunk = parts.pop() ?? '';
    const lines = parts.filter((l) => l.length > 0);
    if (lines.length === 0) return;
    this.linesReceived.update((n) => n + lines.length);
    this.appendFeedLines(lines);
    this.analyzer.appendLiveStreamLines(lines);
  }

  /**
   * Builds instant newest-first feed rows from received stream lines while the
   * worker asynchronously parses the same lines for traces & issue detection.
   */
  private appendFeedLines(lines: string[]): void {
    if (lines.length === 0) return;
    const batchId = this.streamBatchId();
    const currentRows = this.liveEntries();
    const freshRows: LiveStreamRow[] = [];
    let continuationChanged = false;

    for (const line of lines) {
      if (!line.trim()) continue;

      if (this.shouldGroupAsContinuation(line, batchId) && this.activeRow) {
        this.activeRow.rawLines.push(line);
        continuationChanged = true;
        continue;
      }

      const row = this.createLiveRow(line, batchId);
      this.rowById.set(row.id, row);
      this.activeRow = row;
      freshRows.push(row);
    }

    if (!continuationChanged && freshRows.length === 0) return;

    let nextRows: LiveStreamRow[];
    if (freshRows.length === 0) {
      nextRows = [...currentRows];
    } else {
      const freshNewestFirst = freshRows.slice().reverse();
      if (this.isAlreadyAtTop(freshNewestFirst, currentRows)) {
        // Fast path for normal chronological streams: prepend, no full sort.
        nextRows = [...freshNewestFirst, ...currentRows];
      } else {
        nextRows = sortNewestFirst([...currentRows, ...freshRows]);
      }
    }

    this.liveEntries.set(nextRows);
    this.analyzer.markStreamBatchDelivered(batchId);
  }

  private isAlreadyAtTop(freshNewestFirst: LiveStreamRow[], currentRows: LiveStreamRow[]): boolean {
    for (let i = 1; i < freshNewestFirst.length; i++) {
      if (compareNewestFirst(freshNewestFirst[i - 1], freshNewestFirst[i]) > 0) {
        return false;
      }
    }
    if (currentRows.length === 0) return true;
    return compareNewestFirst(freshNewestFirst[freshNewestFirst.length - 1], currentRows[0]) <= 0;
  }

  private shouldGroupAsContinuation(line: string, batchId: number): boolean {
    const active = this.activeRow;
    if (!active || active.batchId !== batchId) return false;

    const trimmed = line.trim();
    if (!trimmed) return false;
    if (/^\s/.test(line)) return true;
    if (/^(at\s|Caused by:|Suppressed:|\.{3}\s*\d+\s+more\b)/i.test(trimmed)) return true;

    return !this.looksLikeLogStart(trimmed);
  }

  private looksLikeLogStart(trimmed: string): boolean {
    const head = trimmed.slice(0, 160);
    if (/^[{\[]/.test(head)) return true;
    if (/^\d{4}[-/]\d{2}[-/]\d{2}[ T]\d{2}:\d{2}/.test(head)) return true;
    if (/^(TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL)\b/i.test(head)) return true;
    return /\b(TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL)\b/.test(head.slice(0, 56));
  }

  private createLiveRow(line: string, batchId: number): LiveStreamRow {
    const trimmed = line.trim();
    const header = trimmed.slice(0, 240);

    let timestamp: string | undefined;
    let parsedTimeMs: number | undefined;
    const timestampMatch = header.match(
      /^(\d{4}[-/]\d{2}[-/]\d{2}[ T]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?)/,
    );
    if (timestampMatch) {
      const normalized = timestampMatch[1].replace(/\//g, '-').replace(',', '.');
      const parsed = new Date(normalized.replace(' ', 'T'));
      if (!isNaN(parsed.getTime())) {
        parsedTimeMs = parsed.getTime();
        timestamp = parsed.toISOString();
      } else {
        timestamp = normalized;
      }
    }

    let level: LogLevel = 'UNKNOWN';
    const levelMatch = header.match(/\b(TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL)\b/i);
    if (levelMatch) {
      const upper = levelMatch[1].toUpperCase();
      level = (upper === 'WARNING' ? 'WARN' : upper) as LogLevel;
    }

    // Spring Sleuth: [service,traceId,spanId,thread]
    const sleuthMatch = header.match(/\[([a-zA-Z0-9_.-]+),([a-zA-Z0-9_.-]*),/);
    const service = sleuthMatch?.[1]?.trim() || 'live-stream';
    const traceId = sleuthMatch?.[2]?.trim() || undefined;

    return {
      id: `live-row-${++this.rowCounter}`,
      batchId,
      lineNumber: ++this.streamLineCounter,
      timestamp,
      parsedTimeMs,
      level,
      service,
      traceId,
      message: trimmed,
      rawLines: [line],
    };
  }
}
