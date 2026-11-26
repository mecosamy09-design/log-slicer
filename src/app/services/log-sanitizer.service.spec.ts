import { TestBed } from '@angular/core/testing';
import { LogSanitizerService } from './log-sanitizer.service';
import { LogEntry } from '../models/log-entry.model';

describe('LogSanitizerService', () => {
  let service: LogSanitizerService;

  beforeEach(() => {
    TestBed.configureTestingModule({});
    service = TestBed.inject(LogSanitizerService);
  });

  it('should be created', () => {
    expect(service).toBeTruthy();
  });

  it('should redact Bearer tokens', () => {
    const input = 'Headers: { Authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.s654321.xyz" }';
    const result = service.sanitizeText(input);
    expect(result).not.toContain('s654321.xyz');
    expect(result).toContain('Bearer [REDACTED]');
  });

  it('should redact raw JWT strings', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const input = `User session token: ${jwt}`;
    const result = service.sanitizeText(input);
    expect(result).not.toContain('SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c');
    expect(result).toContain('[REDACTED_JWT]');
  });

  it('should redact api_key, password, and secrets in key-value format', () => {
    const input = 'db_connection: password="SuperSecretPassword123!" api_key=ak_live_9876543210 secret: "top-secret-val"';
    const result = service.sanitizeText(input);
    expect(result).not.toContain('SuperSecretPassword123!');
    expect(result).not.toContain('ak_live_9876543210');
    expect(result).not.toContain('top-secret-val');
    expect(result).toContain('password="[REDACTED]"');
    expect(result).toContain('api_key=[REDACTED]');
    expect(result).toContain('secret: "[REDACTED]"');
  });

  it('should redact email addresses', () => {
    const input = 'Failed login attempt for developer.john.doe@enterprise-cloud.io from IP 192.168.1.1';
    const result = service.sanitizeText(input);
    expect(result).not.toContain('developer.john.doe@enterprise-cloud.io');
    expect(result).toContain('[REDACTED_EMAIL]');
    expect(result).toContain('192.168.1.1');
  });

  it('should redact credit card numbers while preserving HTTP status codes and timestamps', () => {
    const input = '2026-11-19T14:22:01.123Z HTTP 500 card=4111222233334444 status=200 port=8080';
    const result = service.sanitizeText(input);
    expect(result).not.toContain('4111222233334444');
    expect(result).toContain('[REDACTED_CARD]');
    expect(result).toContain('HTTP 500');
    expect(result).toContain('status=200');
    expect(result).toContain('port=8080');
    expect(result).toContain('2026-11-19T14:22:01.123Z');
  });

  it('should preserve SQL structure and exception names in LogEntry', () => {
    const entry: LogEntry = {
      id: 'entry-1',
      lineNumber: 42,
      endLineNumber: 43,
      hasTimestamp: true,
      timestamp: '2026-11-19T14:22:01.123Z',
      level: 'ERROR',
      service: 'order-service',
      message: 'Failed executing SELECT id, order_total FROM orders WHERE user_email = "test@example.com" AND api_key="secretKey123"',
      rawLines: [
        'Failed executing SELECT id, order_total FROM orders WHERE user_email = "test@example.com" AND api_key="secretKey123"',
        'java.lang.NullPointerException: Cannot invoke order.getTotal() at com.example.orders.OrderController.process(OrderController.java:54)'
      ],
      hasDuration: true,
      durationMs: 145,
      isSql: true,
      isHttp: false,
      callType: 'DB_QUERY',
      isNoise: false,
    };

    const sanitized = service.sanitizeLogEntry(entry);
    expect(sanitized.message).toContain('SELECT id, order_total FROM orders WHERE user_email = "[REDACTED_EMAIL]"');
    expect(sanitized.message).toContain('api_key="[REDACTED]"');
    expect(sanitized.rawLines[1]).toContain('java.lang.NullPointerException');
    expect(sanitized.rawLines[1]).toContain('OrderController.java:54');
    expect(sanitized.durationMs).toBe(145);
  });
});
