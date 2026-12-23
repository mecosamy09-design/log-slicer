import { describe, expect, it } from 'vitest';
import { analyzeMultiFiles } from './log-analyzer.worker';
import { LogSanitizerService } from '../services/log-sanitizer.service';

const config = { healthAndMetrics: true, securityAndAuth: true, corsPreflight: true, customIgnore: [] };
const run = (lines: string[], fileName = 'app.log') =>
  analyzeMultiFiles([{ fileName, content: lines.join('\n') }], config, 5);

describe('log parsing regressions', () => {
  it('handles a large file without overflowing the stack', () => {
    const lines = Array.from({ length: 200_000 }, (_, i) => `2026-12-03 10:00:00.000 INFO line ${i}`);
    expect(() => run(lines)).not.toThrow();
  });

  it('keeps the whole message when it contains colons', () => {
    const [entry] = run(['2026-12-03 10:00:00 ERROR Payment failed: gateway said: card declined']).rawEntries;
    expect(entry.message).toBe('Payment failed: gateway said: card declined');
  });

  it('keeps an exception printed on the next line with the request that logged it', () => {
    const { rawEntries, report } = run([
      '2026-12-03 10:00:00.300 ERROR [orders,abc,s1,true] 1 --- [e-1] c.a.OrderService : Checkout failed',
      'com.acme.CheckoutException: no stock',
      '\tat com.acme.OrderService.checkout(OrderService.java:88)',
      'Caused by: java.net.ConnectException: Connection refused',
      '\tat com.acme.InventoryClient.reserve(InventoryClient.java:41)',
    ]);
    expect(rawEntries.length).toBe(1);
    expect(report.issueGroups![0].exceptionType).toBe('ConnectException');
  });

  it('reads levels written as level=error, [error], SEVERE and numbers', () => {
    const levels = run([
      'time=2026-12-03T11:00:03Z level=error msg="broker unreachable"',
      '2026-12-03 11:00:04 [error] upstream timed out',
      '2026-12-03 11:00:05 SEVERE Servlet crashed',
      '{"time":"2026-12-03T10:00:01Z","level":50,"msg":"pino"}',
    ]).rawEntries.map((e) => e.level);
    expect(levels).toEqual(['ERROR', 'ERROR', 'ERROR', 'ERROR']);
  });

  it('does not treat "0 errors" or "update your settings" as a problem or a query', () => {
    const entries = run(['finished with 0 errors, no failure', 'please update your settings']).rawEntries;
    expect(entries.map((e) => e.level)).toEqual(['INFO', 'INFO']);
    expect(entries.some((e) => e.isSql)).toBe(false);
  });

  it('reads ambiguous dates as day/month/year', () => {
    const [entry] = run(['03/12/2026 14:22:01.123 ERROR x']).rawEntries;
    expect(new Date(entry.parsedTimeMs!).getMonth()).toBe(11);
  });

  it('does not report N+1 for calls spread out in time with no trace id', () => {
    const lines = [0, 1, 2, 3, 4, 5].map(
      (i) => `10.0.0.1 - - [19/Nov/2026:14:${i}0:01 +0000] "GET /api/orders/${i} HTTP/1.1" 200 1 "-" "x"`,
    );
    expect(run(lines, 'access.log').report.n1Patterns).toEqual([]);
  });

  it('does not call unrelated errors consequences of each other', () => {
    const { rawEntries } = run(['2026-12-03 10:00:00 ERROR card declined', '2026-12-03 11:00:00 ERROR disk full']);
    expect(rawEntries.map((e) => e.isRootCause)).toEqual([true, true]);
  });

  it('redacts a password written as JSON', () => {
    expect(new LogSanitizerService().sanitizeText('{"password":"hunter2"}')).not.toContain('hunter2');
  });
});
