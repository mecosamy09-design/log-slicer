import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { MatIconModule } from '@angular/material/icon';
import { LogAnalyzerService } from '../../services/log-analyzer.service';
import { AiExplainerService } from '../../services/ai-explainer.service';
import { I18nService } from '../../services/i18n.service';
import { IssueGroup, IssueLineReference, LogEntry, N1Pattern } from '../../models/log-entry.model';
import { causeHint } from '../../utils/cause-hint';

const LINES_BEFORE = 4;
const LINES_AFTER = 5;

/** The "Problems" view: every distinct error, with its cause and what led to it */
@Component({
  selector: 'app-issue-groups',
  standalone: true,
  imports: [MatIconModule],
  templateUrl: './issue-groups.component.html',
  styleUrls: ['./issue-groups.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class IssueGroupsComponent {
  readonly analyzer = inject(LogAnalyzerService);
  readonly ai = inject(AiExplainerService);
  readonly i18n = inject(I18nService);

  readonly query = signal('');
  readonly pickedId = signal<string | null>(null);
  readonly copied = signal(false);

  /** Root causes first, then the most frequent */
  readonly problems = computed<IssueGroup[]>(() => {
    const q = this.query().trim().toLowerCase();
    return this.analyzer
      .issueGroups()
      .filter(
        (g) =>
          !q ||
          [g.exceptionType, g.sampleMessage, g.topFrame, g.logger, g.errorId, ...g.services, ...g.traceIds]
            .some((value) => value?.toLowerCase().includes(q)),
      )
      .sort(
        (a, b) =>
          Number(!!a.isCascading) - Number(!!b.isCascading) ||
          b.occurrences - a.occurrences ||
          (b.lastSeenMs ?? 0) - (a.lastSeenMs ?? 0),
      );
  });

  readonly selected = computed<IssueGroup | null>(() => {
    const list = this.problems();
    return list.find((g) => g.id === this.pickedId()) ?? list[0] ?? null;
  });

  readonly slowdowns = computed<N1Pattern[]>(() => this.analyzer.report()?.n1Patterns ?? []);

  readonly story = computed(() => {
    const issue = this.selected();
    if (!issue) return null;
    const entry = issue.representativeEntry;
    const trace = this.analyzer.traceMap().get(issue.representativeTraceId);
    const untraced = issue.representativeTraceId.startsWith('UNTRACED');
    const entries = trace?.entries ?? [entry];
    const at = Math.max(0, entries.findIndex((e) => e.id === entry.id));
    return {
      entry,
      untraced,
      before: entries.slice(Math.max(0, at - LINES_BEFORE), at),
      after: entries
        .slice(at + 1)
        .filter((e) => e.level === 'ERROR' || e.level === 'FATAL' || e.level === 'WARN')
        .slice(0, LINES_AFTER),
      stack: entry.rawLines.length > 1 ? entry.rawLines.join('\n') : '',
      hint: causeHint(`${issue.exceptionType} ${issue.sampleMessage}`),
    };
  });

  title(issue: IssueGroup): string {
    const generic = issue.exceptionType === 'LogError' || issue.exceptionType === 'FatalError';
    return generic ? issue.sampleMessage : issue.exceptionType;
  }

  subtitle(issue: IssueGroup): string {
    return this.title(issue) === issue.sampleMessage ? (issue.logger ?? '') : issue.sampleMessage;
  }

  time(ts?: string): string {
    return ts?.match(/\d{2}:\d{2}:\d{2}/)?.[0] ?? '';
  }

  seen(issue: IssueGroup): string {
    const where = issue.services.join(', ');
    const first = this.time(issue.firstSeen);
    const last = this.time(issue.lastSeen);
    if (issue.occurrences === 1) return `Seen once in ${where}${first ? ` at ${first}` : ''}`;
    const when = first ? `, first at ${first} and last at ${last}` : '';
    return `Seen ${issue.occurrences} times in ${where}${when}`;
  }

  firstLine(entry: LogEntry): string {
    return entry.message.split('\n')[0];
  }

  select(issue: IssueGroup): void {
    this.pickedId.set(issue.id);
    this.copied.set(false);
  }

  openInTimeline(issue: IssueGroup, ref?: IssueLineReference): void {
    this.analyzer.filterByIssueGroup(issue, ref, true);
  }

  openSlowdown(pattern: N1Pattern): void {
    this.analyzer.inspectN1Pattern(pattern);
  }

  diagnose(issue: IssueGroup): void {
    this.ai.diagnoseIssueGroup(issue, this.analyzer.traceMap().get(issue.representativeTraceId) ?? null);
  }

  copy(issue: IssueGroup): void {
    const entry = issue.representativeEntry;
    const text = [
      `${issue.exceptionType}: ${issue.sampleMessage}`,
      `Service: ${issue.services.join(', ')}`,
      `File: ${entry.sourceFile}:${entry.lineNumber}`,
      `Seen ${issue.occurrences} time(s)`,
      '',
      entry.rawLines.join('\n'),
    ].join('\n');
    void navigator.clipboard?.writeText(text).then(() => this.copied.set(true));
  }
}
