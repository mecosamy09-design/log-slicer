import { LogEntry } from '../models/log-entry.model';
import { computeIssueFingerprint } from './issue-grouping';

const HIGH_SIGNAL_WARN_RE =
  /\b(timeout|timed\s*out|time\s*out|connection\s+refused|connection\s+reset|reset\s+by\s+peer|unable\s+to\s+acquire\s+jdbc|hikaripool|datasource|broker\s+unavailable|pool\s+exhausted|socket\s+timeout|connectexception|unavailable|outofmemory|oom|failed\s+to\s+connect|circuit\s*breaker|deadlock|status\s*(?:4\d\d|5\d\d|failed|failure)|status\s*failure|status_failure|exception|failure)\b/i;

const ROUTINE_WARN_RE =
  /\b(deprecated|actuator|health\s*check|cors|csrf|deprecated\s+api)\b/i;

export function isHighSignalWarnEntry(entry: LogEntry): boolean {
  if (entry.level !== 'WARN') return false;
  const text = (entry.message + '\n' + (entry.rawLines?.join('\n') || '')).toLowerCase();
  if (ROUTINE_WARN_RE.test(text) && !HIGH_SIGNAL_WARN_RE.test(text)) return false;
  return HIGH_SIGNAL_WARN_RE.test(text);
}

export function isCriticalForRadar(entry: LogEntry): boolean {
  if (entry.isNoise) return false;
  if (entry.level === 'ERROR' || entry.level === 'FATAL') return true;
  return isHighSignalWarnEntry(entry);
}

export function stableIssueMetaForEntry(entry: LogEntry) {
  return computeIssueFingerprint(entry);
}
