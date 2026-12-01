import { describe, expect, it } from 'vitest';
import { Trace } from '../models/log-entry.model';
import {
  classifyDiagnosisFromEvidence,
  parseAiTypeToken,
  reconcileDiagnosisType,
} from './diagnosis-classification';

const healthyTrace: Trace = {
  traceId: 't-healthy',
  durationMs: 12,
  logCount: 3,
  warningCount: 0,
  criticalCount: 0,
  hasN1: false,
  n1Patterns: [],
  serviceHops: ['gateway'],
  services: ['gateway'],
  sourceFiles: ['gateway.log'],
  fileHops: ['gateway.log'],
  fileContributions: [],
  entries: [
    {
      id: 'e1',
      lineNumber: 1,
      endLineNumber: 1,
      hasTimestamp: true,
      level: 'INFO',
      service: 'gateway',
      message: 'GET /health 200 OK in 8ms',
      rawLines: ['GET /health 200 OK in 8ms'],
      hasDuration: true,
      durationMs: 8,
      isSql: false,
      isHttp: true,
      callType: 'HTTP_CALL',
      isNoise: false,
    },
  ],
  waterfallSteps: [],
};

describe('diagnosis-classification', () => {
  it('classifies healthy trace as NO_ISSUE', () => {
    const c = classifyDiagnosisFromEvidence(healthyTrace);
    expect(c.type).toBe('NO_ISSUE');
    expect(c.hasActionableIssue).toBe(false);
    expect(c.severity).toBe('healthy');
  });

  it('classifies NullPointer with app frame as CODE', () => {
    const trace: Trace = {
      ...healthyTrace,
      traceId: 't-npe',
      criticalCount: 1,
      entries: [
        {
          id: 'e2',
          lineNumber: 10,
          endLineNumber: 14,
          hasTimestamp: true,
          level: 'ERROR',
          service: 'order-service',
          message: 'java.lang.NullPointerException\n\tat com.fawry.orders.OrderService.submit(OrderService.java:88)',
          rawLines: [
            'java.lang.NullPointerException',
            '\tat com.fawry.orders.OrderService.submit(OrderService.java:88)',
          ],
          hasDuration: false,
          isSql: false,
          isHttp: false,
          callType: 'NONE',
          isNoise: false,
          isRootCause: true,
        },
      ],
    };
    const c = classifyDiagnosisFromEvidence(trace);
    expect(c.type).toBe('CODE');
    expect(c.origin).toContain('com.fawry.orders.OrderService');
  });

  it('classifies connection refused as SERVER_CONFIG', () => {
    const trace: Trace = {
      ...healthyTrace,
      traceId: 't-srv',
      criticalCount: 1,
      entries: [
        {
          id: 'e3',
          lineNumber: 5,
          endLineNumber: 6,
          hasTimestamp: true,
          level: 'ERROR',
          service: 'gateway',
          message: 'Connection refused: connect to inventory-service:8080',
          rawLines: ['Connection refused: connect to inventory-service:8080'],
          hasDuration: false,
          isSql: false,
          isHttp: false,
          callType: 'NONE',
          isNoise: false,
        },
      ],
    };
    const c = classifyDiagnosisFromEvidence(trace);
    expect(c.type).toBe('SERVER_CONFIG');
  });

  it('parses AI type tokens and reconciles against evidence', () => {
    expect(parseAiTypeToken('NO_ISSUE')).toBe('NO_ISSUE');
    expect(parseAiTypeToken('MIXED / Needs Check')).toBe('MIXED');
    expect(parseAiTypeToken('SERVER_CONFIG')).toBe('SERVER_CONFIG');

    const healthy = classifyDiagnosisFromEvidence(healthyTrace);
    expect(reconcileDiagnosisType(healthy, 'CODE')).toBe('NO_ISSUE');
  });
});