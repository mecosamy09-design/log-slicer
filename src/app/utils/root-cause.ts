import { LogEntry } from '../models/log-entry.model';

/** Without a trace id, errors further apart than this are treated as separate incidents */
const SAME_INCIDENT_MS = 2000;

/**
 * Marks one entry of each incident as the root cause and the rest as its consequences.
 * Entries must be in chronological order.
 */
export function tagRootCauses(errors: LogEntry[], untraced: boolean): void {
  const incidents: LogEntry[][] = [];
  for (const entry of errors) {
    const current = incidents[incidents.length - 1];
    const previous = current?.[current.length - 1];
    const related =
      previous &&
      (!untraced ||
        (entry.parsedTimeMs !== undefined &&
          previous.parsedTimeMs !== undefined &&
          entry.sourceFile === previous.sourceFile &&
          entry.parsedTimeMs - previous.parsedTimeMs <= SAME_INCIDENT_MS));
    if (related) current.push(entry);
    else incidents.push([entry]);
  }

  for (const incident of incidents) {
    const root =
      incident.find((e) => e.rawLines.some((l) => l.trim().startsWith('Caused by:'))) ??
      incident.find((e) => e.rawLines.length > 1) ??
      incident.find((e) => e.message.includes('Exception')) ??
      incident[0];
    for (const entry of incident) {
      entry.isRootCause = entry === root;
      entry.isCascadingError = entry !== root;
    }
  }
}
