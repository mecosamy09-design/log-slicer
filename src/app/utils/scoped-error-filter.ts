import { AnalysisReport, LogEntry } from '../models/log-entry.model';

export type ScopedFilterType = 'auto' | 'supplierId' | 'beId' | 'traceId' | 'asyncId' | 'threadId' | 'errorId';

export interface ScopedFilterState {
  type: ScopedFilterType;
  value: string;
  errorsOnly: boolean;
}

export const SCOPED_FILTER_OPTIONS: { value: ScopedFilterType; label: string; short: string }[] = [
  { value: 'auto', label: 'Auto-Detect (Any ID)', short: 'any ID' },
  { value: 'supplierId', label: 'Supplier ID', short: 'supplierId' },
  { value: 'beId', label: 'Business Entity ID', short: 'beId' },
  { value: 'traceId', label: 'Trace ID', short: 'traceId' },
  { value: 'asyncId', label: 'Async ID', short: 'asyncId' },
  { value: 'threadId', label: 'Thread ID', short: 'threadId' },
  { value: 'errorId', label: 'Error ID', short: 'errorId' },
];

export type MatchReason = 'direct' | 'trace' | 'errorId' | 'thread';

export interface ScopedErrorHit {
  entry: LogEntry;
  traceId: string;
  reason: MatchReason;
}

export interface ScopedErrorResult {
  hits: ScopedErrorHit[];
  errorCount: number;
  matchedKeyTypes: ScopedFilterType[];
  traceIds: Set<string>;
}

type KeyType = Exclude<ScopedFilterType, 'auto'>;
const KEY_TYPES: KeyType[] = ['supplierId', 'beId', 'traceId', 'asyncId', 'threadId', 'errorId'];

/** O(1) lookup index: key type -> lowercase value -> entry positions. Built once per report. */
export interface ScopedErrorIndex {
  entries: LogEntry[];
  entryTrace: string[];
  maps: Record<KeyType, Map<string, number[]>>;
  /** keys per entry (for correlation) */
  entryKeys: Array<Partial<Record<KeyType, string[]>>>;
  byTrace: Map<string, number[]>;
  byThread: Map<string, number[]>;
  byErrorId: Map<string, number[]>;
}

const THREAD_WINDOW_MS = 30_000;
const THREAD_WINDOW_LINES = 300;

const VALUE = String.raw`\s*(?:\[([^\]]*)\]|["']?([A-Za-z0-9][\w.\-:]*))`;
const RX = {
  supplierId: new RegExp(String.raw`supplier[\s_-]?ids?["']?(?:\s*[=:]|\s+(?=\d))` + VALUE, 'gi'),
  beId: new RegExp(String.raw`\b(?:be[\s_-]?ids?|business[\s_-]?entity[\s_-]?ids?)["']?\s*[=:]` + VALUE, 'gi'),
  beIdPath: /business-entities\/([A-Za-z0-9][\w.-]*)/gi,
  errorId: new RegExp(String.raw`error[\s_-]?(?:id|code)["']?\s*[=:]` + VALUE, 'gi'),
  asyncId: new RegExp(
    String.raw`(?:async|job|event|message|request)[\s_-]?id["']?\s*[=:]` + VALUE,
    'gi'
  ),
  exception: /\b((?:[a-z_][\w]*\.)+[A-Z]\w*(?:Exception|Error))\b/g,
};

function addKey(rec: Partial<Record<KeyType, string[]>>, type: KeyType, raw: string | undefined): void {
  const v = raw?.trim().toLowerCase();
  if (!v) return;
  (rec[type] ??= []).includes(v) || rec[type]!.push(v);
}

function scan(text: string, rx: RegExp, cb: (v: string) => void): void {
  rx.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(text))) {
    if (m[1] !== undefined && m[2] === undefined && rx.source.includes('\\[')) {
      for (const part of m[1].split(/[,\s]+/)) if (part) cb(part.replace(/["']/g, ''));
    } else {
      cb(m[2] ?? m[1]);
    }
  }
}

export function extractEntryKeys(entry: LogEntry): Partial<Record<KeyType, string[]>> {
  const rec: Partial<Record<KeyType, string[]>> = {};
  addKey(rec, 'traceId', entry.traceId);
  addKey(rec, 'asyncId', entry.asyncId);
  addKey(rec, 'threadId', entry.threadName);

  const text = entry.rawLines?.length ? entry.rawLines.join('\n') : entry.message;
  const head = entry.message + '\n' + text;
  scan(head, RX.supplierId, (v) => addKey(rec, 'supplierId', v));
  scan(head, RX.beId, (v) => addKey(rec, 'beId', v));
  scan(head, RX.beIdPath, (v) => addKey(rec, 'beId', v));
  scan(head, RX.asyncId, (v) => addKey(rec, 'asyncId', v));
  if (entry.level === 'ERROR' || entry.level === 'FATAL' || /error[\s_-]?(id|code)/i.test(head)) {
    scan(head, RX.errorId, (v) => addKey(rec, 'errorId', v));
    if (entry.level === 'ERROR') {
      scan(text, RX.exception, (v) => {
        addKey(rec, 'errorId', v);
        addKey(rec, 'errorId', v.slice(v.lastIndexOf('.') + 1));
      });
    }
  }
  return rec;
}

function push(map: Map<string, number[]>, key: string, idx: number): void {
  const arr = map.get(key);
  if (arr) arr.push(idx);
  else map.set(key, [idx]);
}

export function buildScopedErrorIndex(report: AnalysisReport | null): ScopedErrorIndex | null {
  if (!report) return null;
  const entries: LogEntry[] = [];
  const entryTrace: string[] = [];
  const seen = new Set<LogEntry>();
  for (const t of report.traces) {
    for (const e of t.entries) {
      if (seen.has(e)) continue;
      seen.add(e);
      entries.push(e);
      entryTrace.push(t.traceId);
    }
  }
  for (const e of report.untracedEntries ?? []) {
    if (seen.has(e)) continue;
    seen.add(e);
    entries.push(e);
    entryTrace.push(e.traceId ?? '');
  }

  const maps = {} as Record<KeyType, Map<string, number[]>>;
  for (const k of KEY_TYPES) maps[k] = new Map();
  const byTrace = new Map<string, number[]>();
  const byThread = new Map<string, number[]>();
  const byErrorId = new Map<string, number[]>();
  const entryKeys: ScopedErrorIndex['entryKeys'] = [];

  entries.forEach((e, i) => {
    const keys = extractEntryKeys(e);
    entryKeys.push(keys);
    for (const k of KEY_TYPES) for (const v of keys[k] ?? []) push(maps[k], v, i);
    const tid = (entryTrace[i] || e.traceId || '').toLowerCase();
    if (tid) push(byTrace, tid, i);
    for (const v of keys.threadId ?? []) push(byThread, v, i);
    for (const v of keys.errorId ?? []) push(byErrorId, v, i);
  });

  return { entries, entryTrace, maps, entryKeys, byTrace, byThread, byErrorId };
}

const isError = (e: LogEntry): boolean => e.level === 'ERROR';

function lookup(map: Map<string, number[]>, needle: string, out: Set<number>): boolean {
  let found = false;
  const exact = map.get(needle);
  if (exact) {
    exact.forEach((i) => out.add(i));
    return true;
  }
  // partial fallback scans distinct keys only (far fewer than entries)
  if (needle.length >= 3) {
    for (const [k, idxs] of map) {
      if (k.includes(needle)) {
        idxs.forEach((i) => out.add(i));
        found = true;
      }
    }
  }
  return found;
}

/** Normalizes things like "supplierId=5544", "beId: 12", "trace 1a2b" to the bare value. */
export function normalizeScopedValue(raw: string): string {
  const v = raw.trim();
  const m = v.match(/^[A-Za-z_\s-]{2,24}?\s*[=:]\s*["']?([^\s"',;]+)["']?$/);
  return (m ? m[1] : v).toLowerCase();
}

export function computeScopedErrors(
  index: ScopedErrorIndex | null,
  filter: ScopedFilterState | null
): ScopedErrorResult {
  const empty: ScopedErrorResult = { hits: [], errorCount: 0, matchedKeyTypes: [], traceIds: new Set() };
  if (!index || !filter) return empty;
  const needle = normalizeScopedValue(filter.value);
  if (!needle) return empty;

  const seeds = new Set<number>();
  const matchedKeyTypes: ScopedFilterType[] = [];
  const types: KeyType[] = filter.type === 'auto' ? KEY_TYPES : [filter.type];
  for (const t of types) {
    const before = seeds.size;
    lookup(index.maps[t], needle, seeds);
    if (seeds.size > before) matchedKeyTypes.push(t);
  }
  if (seeds.size === 0) return empty;

  const reasons = new Map<number, MatchReason>();
  const mark = (i: number, r: MatchReason) => {
    if (!reasons.has(i)) reasons.set(i, r);
  };

  const traceIds = new Set<string>();
  const errorIds = new Set<string>();
  const threadWin = new Map<string, { minT: number; maxT: number; minL: number; maxL: number; hasT: boolean }>();

  for (const i of seeds) {
    const e = index.entries[i];
    if (isError(e)) mark(i, 'direct');
    const tid = (index.entryTrace[i] || e.traceId || '').toLowerCase();
    if (tid) traceIds.add(tid);
    if (isError(e)) for (const v of index.entryKeys[i].errorId ?? []) errorIds.add(v);
    for (const th of index.entryKeys[i].threadId ?? []) {
      const w = threadWin.get(th) ?? { minT: Infinity, maxT: -Infinity, minL: Infinity, maxL: -Infinity, hasT: false };
      if (e.parsedTimeMs != null) {
        w.hasT = true;
        w.minT = Math.min(w.minT, e.parsedTimeMs);
        w.maxT = Math.max(w.maxT, e.parsedTimeMs);
      }
      w.minL = Math.min(w.minL, e.lineNumber);
      w.maxL = Math.max(w.maxL, e.lineNumber);
      threadWin.set(th, w);
    }
  }

  // Same traceId -> ERRORs in the correlated request
  for (const tid of traceIds) {
    for (const i of index.byTrace.get(tid) ?? []) if (isError(index.entries[i])) mark(i, 'trace');
  }
  // Same errorId / exception of any error matched so far
  for (const i of reasons.keys()) for (const v of index.entryKeys[i].errorId ?? []) errorIds.add(v);
  for (const id of errorIds) {
    for (const i of index.byErrorId.get(id) ?? []) if (isError(index.entries[i])) mark(i, 'errorId');
  }
  // Same thread inside the request window following the matching line
  for (const [th, w] of threadWin) {
    for (const i of index.byThread.get(th) ?? []) {
      const e = index.entries[i];
      if (!isError(e)) continue;
      const inWindow =
        w.hasT && e.parsedTimeMs != null
          ? e.parsedTimeMs >= w.minT && e.parsedTimeMs <= w.maxT + THREAD_WINDOW_MS
          : e.lineNumber >= w.minL && e.lineNumber <= w.maxL + THREAD_WINDOW_LINES;
      if (inWindow) mark(i, 'thread');
    }
  }

  const errorHitIdx = [...reasons.keys()];
  let all = errorHitIdx;
  if (!filter.errorsOnly) {
    const set = new Set<number>(errorHitIdx);
    seeds.forEach((i) => set.add(i));
    all = [...set];
    for (const i of seeds) mark(i, 'direct');
  }

  const hits: ScopedErrorHit[] = all
    .map((i) => ({
      entry: index.entries[i],
      traceId: index.entryTrace[i] || index.entries[i].traceId || '',
      reason: reasons.get(i) ?? 'direct',
    }))
    .sort(
      (a, b) =>
        (a.entry.parsedTimeMs ?? 0) - (b.entry.parsedTimeMs ?? 0) ||
        (a.entry.sourceFile ?? '').localeCompare(b.entry.sourceFile ?? '') ||
        a.entry.lineNumber - b.entry.lineNumber
    );

  return {
    hits,
    errorCount: hits.filter((h) => isError(h.entry)).length,
    matchedKeyTypes,
    traceIds: new Set(hits.map((h) => h.traceId).filter(Boolean)),
  };
}
