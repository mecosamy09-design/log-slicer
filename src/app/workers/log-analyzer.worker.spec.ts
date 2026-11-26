import { describe, it, expect } from 'vitest';
import {
  normalizeSQL,
  extractAndNormalizeSQL,
  normalizeHTTP,
  extractAndNormalizeHTTP,
  parseAndGroupLines,
  detectN1Patterns,
  buildWaterfallWithFolding,
  isLogNoise,
  reFilterCachedLogs,
} from './log-analyzer.worker';
import { LogEntry, NoiseFilterConfig } from '../models/log-entry.model';

describe('Log Analyzer Web Worker Core Engine', () => {
  describe('SQL Signature Normalization', () => {
    it('should normalize numeric IDs to ?', () => {
      const q1 = normalizeSQL('SELECT * FROM branches WHERE branch_id = 104');
      const q2 = normalizeSQL('SELECT * FROM branches WHERE branch_id = 209');
      expect(q1).toBe('SELECT * FROM branches WHERE branch_id = ?');
      expect(q2).toBe('SELECT * FROM branches WHERE branch_id = ?');
      expect(q1).toBe(q2);
    });

    it('should normalize IN (...) clauses to IN (?)', () => {
      const q = normalizeSQL('SELECT * FROM branches WHERE id IN (1, 2, 3, 4)');
      expect(q).toBe('SELECT * FROM branches WHERE id IN (?)');
    });

    it('should normalize string literals to ?', () => {
      const q = normalizeSQL("SELECT * FROM branches WHERE city = 'NYC' AND status = 'ACTIVE'");
      expect(q).toBe("SELECT * FROM branches WHERE city = '?' AND status = '?'");
    });

    it('should strip ORM framework prefixes', () => {
      const res = extractAndNormalizeSQL(
        'Hibernate: select branch0_.id as id1_2_ from branches branch0_ where branch0_.branch_id = 104'
      );
      expect(res).not.toBeNull();
      expect(res?.signature).toBe(
        'select branch0_.id as id1_2_ from branches branch0_ where branch0_.branch_id = ?'
      );
    });
  });

  describe('HTTP Signature Normalization', () => {
    it('should normalize numeric path segments to {id}', () => {
      const h1 = normalizeHTTP('GET', 'http://config-service/api/v1/settings/45');
      const h2 = normalizeHTTP('GET', 'http://config-service/api/v1/settings/92');
      expect(h1).toBe('GET http://config-service/api/v1/settings/{id}');
      expect(h2).toBe('GET http://config-service/api/v1/settings/{id}');
      expect(h1).toBe(h2);
    });

    it('should normalize UUIDs to {id}', () => {
      const h = normalizeHTTP(
        'GET',
        'http://user-service/api/v2/users/550e8400-e29b-41d4-a716-446655440000/orders'
      );
      expect(h).toBe('GET http://user-service/api/v2/users/{id}/orders');
    });

    it('should normalize query parameter values to {val}', () => {
      const h = normalizeHTTP('GET', 'http://catalog/items?page=1&limit=20&filter=active');
      expect(h).toBe('GET http://catalog/items?page={val}&limit={val}&filter={val}');
    });

    it('should extract method and URL from logger line', () => {
      const res = extractAndNormalizeHTTP(
        'Sending request GET http://branch-service:8080/branches/888 HTTP/1.1'
      );
      expect(res).not.toBeNull();
      expect(res?.signature).toBe('GET http://branch-service:8080/branches/{id}');
    });
  });

  describe('Multi-line Grouping & Parser', () => {
    it('should attach stack traces and indented SQL lines to parent log entry', () => {
      const lines = [
        '2026-11-19T14:22:01.000Z ERROR [order-service,trace-123,sp1] c.e.o.OrderService : DB Connection failed',
        'java.sql.SQLException: Connection refused',
        '\tat com.zaxxer.hikari.pool.HikariPool.getConnection(HikariPool.java:180)',
        '\tat org.hibernate.engine.jdbc.connections.internal.DatasourceConnectionProviderImpl.getConnection',
        '2026-11-19T14:22:01.100Z INFO [order-service,trace-123,sp2] c.e.o.OrderService : Operation recovered',
      ];

      const entries = parseAndGroupLines(lines);
      expect(entries.length).toBe(2);
      expect(entries[0].lineNumber).toBe(1);
      expect(entries[0].endLineNumber).toBe(4);
      expect(entries[0].rawLines.length).toBe(4);
      expect(entries[0].message).toContain('HikariPool.java');
      expect(entries[1].lineNumber).toBe(5);
    });
  });

  describe('N+1 Pattern Detection', () => {
    it('should flag CRITICAL when repetitive calls >= 15', () => {
      const entries: LogEntry[] = [];
      const baseTime = new Date('2026-11-19T14:00:00.000Z').getTime();

      for (let i = 1; i <= 18; i++) {
        entries.push({
          id: `log-${i}`,
          lineNumber: i,
          endLineNumber: i,
          timestamp: new Date(baseTime + i * 20).toISOString(),
          parsedTimeMs: baseTime + i * 20,
          hasTimestamp: true,
          level: 'DEBUG',
          service: 'order-service',
          traceId: 'trace-test-crit',
          message: `SELECT * FROM branches WHERE branch_id = ${i}`,
          rawLines: [`SELECT * FROM branches WHERE branch_id = ${i}`],
          hasDuration: true,
          durationMs: 15,
          isSql: true,
          isHttp: false,
          callType: 'DB_QUERY',
          normalizedSignature: 'SELECT * FROM branches WHERE branch_id = ?',
          isNoise: false,
        });
      }

      const patterns = detectN1Patterns('trace-test-crit', entries, 500, 5);
      expect(patterns.length).toBe(1);
      expect(patterns[0].severity).toBe('CRITICAL');
      expect(patterns[0].count).toBe(18);
      expect(patterns[0].wastedDurationMs).toBe(18 * 15);
      expect(patterns[0].signature).toBe('SELECT * FROM branches WHERE branch_id = ?');
      expect(patterns[0].lineNumbers.length).toBe(18);
    });

    it('should flag WARNING when repetitive calls are 5-14', () => {
      const entries: LogEntry[] = [];
      const baseTime = new Date('2026-11-19T14:00:00.000Z').getTime();

      for (let i = 1; i <= 7; i++) {
        entries.push({
          id: `log-${i}`,
          lineNumber: i,
          endLineNumber: i,
          timestamp: new Date(baseTime + i * 20).toISOString(),
          parsedTimeMs: baseTime + i * 20,
          hasTimestamp: true,
          level: 'INFO',
          service: 'config-client',
          traceId: 'trace-test-warn',
          message: `GET http://config-service/api/v1/settings/${i}`,
          rawLines: [`GET http://config-service/api/v1/settings/${i}`],
          hasDuration: false,
          isSql: false,
          isHttp: true,
          callType: 'HTTP_CALL',
          normalizedSignature: 'GET http://config-service/api/v1/settings/{id}',
          isNoise: false,
        });
      }

      const patterns = detectN1Patterns('trace-test-warn', entries, 300, 5);
      expect(patterns.length).toBe(1);
      expect(patterns[0].severity).toBe('WARNING');
      expect(patterns[0].count).toBe(7);
      expect(patterns[0].callType).toBe('HTTP_CALL');
    });
  });

  describe('Smart N+1 Loop Folding in Waterfall', () => {
    it('should fold consecutive repetitive N+1 calls into a single accordion step', () => {
      const entries: LogEntry[] = [];
      const baseTime = new Date('2026-11-19T14:00:00.000Z').getTime();

      // Ingress
      entries.push({
        id: 'entry-1',
        lineNumber: 1,
        endLineNumber: 1,
        parsedTimeMs: baseTime,
        hasTimestamp: true,
        level: 'INFO',
        service: 'gateway',
        message: 'POST /api/v1/orders',
        rawLines: ['POST /api/v1/orders'],
        hasDuration: false,
        isSql: false,
        isHttp: true,
        callType: 'HTTP_CALL',
        normalizedSignature: 'POST /api/v1/orders',
        isNoise: false,
      });

      // 10 consecutive N+1 queries
      for (let i = 1; i <= 10; i++) {
        entries.push({
          id: `query-${i}`,
          lineNumber: 1 + i,
          endLineNumber: 1 + i,
          parsedTimeMs: baseTime + i * 20,
          hasTimestamp: true,
          level: 'DEBUG',
          service: 'order-service',
          message: `SELECT * FROM branches WHERE branch_id = ${i}`,
          rawLines: [`SELECT * FROM branches WHERE branch_id = ${i}`],
          hasDuration: true,
          durationMs: 15,
          isSql: true,
          isHttp: false,
          callType: 'DB_QUERY',
          normalizedSignature: 'SELECT * FROM branches WHERE branch_id = ?',
          isNoise: false,
        });
      }

      // Egress
      entries.push({
        id: 'entry-last',
        lineNumber: 12,
        endLineNumber: 12,
        parsedTimeMs: baseTime + 250,
        hasTimestamp: true,
        level: 'INFO',
        service: 'gateway',
        message: 'Order created 201',
        rawLines: ['Order created 201'],
        hasDuration: false,
        isSql: false,
        isHttp: false,
        callType: 'NONE',
        isNoise: false,
      });

      const n1Patterns = detectN1Patterns('trace-1', entries, 250, 5);
      const steps = buildWaterfallWithFolding(entries, 250, n1Patterns);

      // Should contain 3 steps: Ingress, 1 Folded Group (10 calls), Egress!
      expect(steps.length).toBe(3);
      expect(steps[1].isFoldedGroup).toBe(true);
      expect(steps[1].foldedCount).toBe(10);
      expect(steps[1].foldedSignature).toBe('SELECT * FROM branches WHERE branch_id = ?');
      expect(steps[1].foldedEntries?.length).toBe(10);
    });
  });

  describe('Live Noise Filtering Rules', () => {
    it('should correctly flag health endpoints, CORS, and auth filters', () => {
      const config: NoiseFilterConfig = {
        healthAndMetrics: true,
        securityAndAuth: true,
        corsPreflight: true,
        customIgnore: ['HeartbeatCheck'],
      };

      const healthEntry = { message: 'GET /actuator/health HTTP/1.1', rawLines: [] } as any;
      const corsEntry = { message: 'OPTIONS /api/v1/orders HTTP/1.1', rawLines: [] } as any;
      const authEntry = { message: 'FilterChainProxy : Securing GET /api/v1/items', rawLines: [] } as any;
      const customEntry = { message: 'HeartbeatCheck: node ping ok', rawLines: [] } as any;
      const validEntry = { message: 'POST /api/v1/orders - Order placed', rawLines: [] } as any;

      expect(isLogNoise(healthEntry, config).isNoise).toBe(true);
      expect(isLogNoise(corsEntry, config).isNoise).toBe(true);
      expect(isLogNoise(authEntry, config).isNoise).toBe(true);
      expect(isLogNoise(customEntry, config).isNoise).toBe(true);
      expect(isLogNoise(validEntry, config).isNoise).toBe(false);
    });
  });

  describe('Multi-File Cross-Correlation Engine', () => {
    it('should correlate a trace across multiple distinct log files', () => {
      const file1 = {
        fileName: 'api-gateway.log',
        content: [
          '2026-11-19T14:00:00.000Z INFO [api-gateway,trace-xyz,sp1] c.e.g.Router : Ingress POST /orders',
          '2026-11-19T14:00:00.050Z INFO [api-gateway,trace-xyz,sp2] c.e.g.Router : Forwarding to order-service',
        ].join('\n'),
      };
      const file2 = {
        fileName: 'order-service.log',
        content: [
          '2026-11-19T14:00:00.060Z INFO [order-service,trace-xyz,sp3] c.e.o.OrderController : Received order',
          '2026-11-19T14:00:00.120Z INFO [order-service,trace-xyz,sp4] c.e.o.OrderController : Calling inventory',
        ].join('\n'),
      };
      const file3 = {
        fileName: 'payment-service.log',
        content: [
          '2026-11-19T14:00:00.010Z INFO [payment-service,other-trace,sp9] c.e.p.PaymentService : Idle',
        ].join('\n'),
      };

      const parsedF1 = parseAndGroupLines(file1.content.split('\n'), file1.fileName);
      const parsedF2 = parseAndGroupLines(file2.content.split('\n'), file2.fileName);
      const parsedF3 = parseAndGroupLines(file3.content.split('\n'), file3.fileName);

      const allEntries = [...parsedF1, ...parsedF2, ...parsedF3];
      const multiReport = reFilterCachedLogs(
        allEntries,
        allEntries.length,
        ['api-gateway.log', 'order-service.log', 'payment-service.log'],
        {
          healthAndMetrics: true,
          securityAndAuth: true,
          corsPreflight: true,
          customIgnore: [],
        },
        5
      );

      const traceXyz = multiReport.traces.find((t) => t.traceId === 'trace-xyz');
      expect(traceXyz).toBeDefined();
      expect(traceXyz!.sourceFiles).toContain('api-gateway.log');
      expect(traceXyz!.sourceFiles).toContain('order-service.log');
      expect(traceXyz!.sourceFiles).not.toContain('payment-service.log');

      expect(traceXyz!.fileHops).toEqual(['api-gateway.log', 'order-service.log']);
      expect(traceXyz!.fileContributions?.length).toBe(2);

      const gwContrib = traceXyz!.fileContributions?.find((c) => c.fileName === 'api-gateway.log');
      expect(gwContrib).toBeDefined();
      expect(gwContrib?.logCount).toBe(2);
    });
  });

  describe('Format-Agnostic Parsing & Arbitrary Extensions', () => {
    it('should parse files with any extension (e.g. .out, .err, .stdout) and untraced logs', () => {
      const catalinaOut = [
        'Nov 19 14:00:01 server tomcat[123]: Starting Coyote HTTP/1.1 on http-nio-8080',
        'Nov 19 14:00:02 server tomcat[123]: Initializing Spring Framework Servlet dispatcherServlet',
        'Nov 19 14:00:03 server tomcat[123]: Database connection pool initialized in 450ms',
      ];

      const entries = parseAndGroupLines(catalinaOut, 'catalina.out');
      expect(entries.length).toBe(3);
      expect(entries[0].sourceFile).toBe('catalina.out');
      expect(entries[0].service).toBe('tomcat');
      expect(entries[0].hasTimestamp).toBe(true);

      const report = reFilterCachedLogs(entries, 3, ['catalina.out'], {
        healthAndMetrics: false,
        securityAndAuth: false,
        corsPreflight: false,
        customIgnore: [],
      });

      // Untraced logs must be synthesized into an UNTRACED trace so the UI displays them immediately
      expect(report.traces.length).toBe(1);
      expect(report.traces[0].traceId).toBe('UNTRACED');
      expect(report.traces[0].logCount).toBe(3);
      expect(report.traces[0].waterfallSteps.length).toBe(3);
    });

    it('should parse Nginx/Apache Combined access logs', () => {
      const accessLines = [
        '192.168.1.1 - - [19/Nov/2026:14:00:01 +0000] "GET /api/v1/orders HTTP/1.1" 200 1450 "https://app" "Mozilla" 0.045',
        '192.168.1.1 - - [19/Nov/2026:14:00:02 +0000] "POST /api/v1/orders HTTP/1.1" 201 240 "https://app" "Mozilla" 0.120',
        '192.168.1.2 - - [19/Nov/2026:14:00:03 +0000] "GET /api/v1/unknown HTTP/1.1" 404 42 "https://app" "Mozilla" 0.005',
      ];

      const entries = parseAndGroupLines(accessLines, 'access.log');
      expect(entries.length).toBe(3);
      expect(entries[0].isHttp).toBe(true);
      expect(entries[0].hasDuration).toBe(true);
      expect(entries[0].durationMs).toBe(45);
      expect(entries[1].durationMs).toBe(120);
      expect(entries[2].level).toBe('WARN');
    });

    it('should extract requestId and correlationId as valid trace IDs', () => {
      const lines = [
        '2026-11-19 14:22:01.100 INFO requestId=req-alpha-999 c.e.OrderService : Handling order',
        '2026-11-19 14:22:01.200 INFO correlationId=corr-beta-777 c.e.PaymentService : Charging card',
      ];

      const entries = parseAndGroupLines(lines, 'app.log');
      expect(entries[0].traceId).toBe('req-alpha-999');
      expect(entries[1].traceId).toBe('corr-beta-777');
    });

    it('should preserve and parse unstructured logs without timestamps', () => {
      const rawText = [
        'Starting background worker...',
        'Connecting to Redis cache at 10.0.0.5:6379',
        'ERROR: Failed to authenticate Redis client',
        'Retrying connection in 5s...',
      ];

      const entries = parseAndGroupLines(rawText, 'worker.stderr');
      expect(entries.length).toBe(4);
      expect(entries[2].level).toBe('ERROR');
      expect(entries[0].sourceFile).toBe('worker.stderr');

      const report = reFilterCachedLogs(entries, 4, ['worker.stderr'], {
        healthAndMetrics: false,
        securityAndAuth: false,
        corsPreflight: false,
        customIgnore: [],
      });

      expect(report.traces.length).toBe(1);
      expect(report.traces[0].traceId).toBe('UNTRACED');
      expect(report.traces[0].logCount).toBe(4);
    });
  });
});
