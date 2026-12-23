export interface CauseHint {
  meaning: string;
  check: string;
}

const RULES: [RegExp, CauseHint][] = [
  [/connection refused|ECONNREFUSED/i, {
    meaning: 'Nothing was accepting connections at the address this service called.',
    check: 'Check that the target service is running, and that its host and port are correct.',
  }],
  [/pool (?:is )?exhausted|unable to acquire jdbc|connection is not available|too many connections/i, {
    meaning: 'Every database connection was busy, so this request could not get one.',
    check: 'Look for slow queries or connections that are never closed, then review the pool size.',
  }],
  [/read timed out|timed? ?out|TimeoutException|ETIMEDOUT/i, {
    meaning: 'A call took longer than the allowed time and was abandoned.',
    check: 'Find which call was slow and check that system’s load before raising the timeout.',
  }],
  [/unknownhost|ENOTFOUND|name or service not known/i, {
    meaning: 'The host name could not be resolved.',
    check: 'Check the configured host name and DNS from the server that logged this.',
  }],
  [/deadlock/i, {
    meaning: 'Two transactions were each waiting for a lock the other one held.',
    check: 'Make both code paths update rows in the same order, or retry the transaction.',
  }],
  [/OutOfMemory|heap out of memory|\bOOM/i, {
    meaning: 'The process ran out of memory.',
    check: 'Take a heap dump and look for large result sets or caches without a limit.',
  }],
  [/NullPointerException|cannot read propert|NoneType|nil pointer/i, {
    meaning: 'The code used a value that was empty.',
    check: 'Open the line shown under “Where it started” and find which value can be missing.',
  }],
  [/duplicate (?:key|entry)|unique constraint|ConstraintViolation/i, {
    meaning: 'The database rejected a write that breaks one of its rules.',
    check: 'Check for a repeated request or missing validation before the save.',
  }],
  [/no space left|disk full/i, {
    meaning: 'The disk is full.',
    check: 'Free space on that server and check log rotation.',
  }],
  [/\b(?:401|403)\b.*(?:unauthori[sz]ed|forbidden)|unauthori[sz]ed|access denied/i, {
    meaning: 'The request was not allowed to do this.',
    check: 'Check the token or credentials used for the call and whether they expired.',
  }],
  [/NotFound|not found|\b404\b/i, {
    meaning: 'Something this request needed did not exist.',
    check: 'Check the ID in the request and whether that record is missing or inactive.',
  }],
  [/inactive|archived|disabled/i, {
    meaning: 'A record exists but is switched off.',
    check: 'Check the record’s status and whether it should be active.',
  }],
  [/\b50[0234]\b|Internal Server Error|Bad Gateway|Service Unavailable/i, {
    meaning: 'A service this one depends on failed.',
    check: 'Look at the called service’s log for the same request.',
  }],
];

/** A plain-language reading of common failures. Returns nothing rather than guessing. */
export function causeHint(errorText: string): CauseHint | undefined {
  return RULES.find(([pattern]) => pattern.test(errorText))?.[1];
}
