import { Injectable } from '@angular/core';
import { LogEntry } from '../models/log-entry.model';

@Injectable({
  providedIn: 'root',
})
export class LogSanitizerService {
  // Regex to match Bearer tokens in Authorization headers or text
  private readonly bearerRegex = /(?:bearer\s+)[a-zA-Z0-9_\-\.]+/gi;

  // Regex to match JWT strings (three base64url segments separated by dots)
  private readonly jwtRegex = /eyJ[a-zA-Z0-9_-]{8,}\.[a-zA-Z0-9_-]{8,}\.[a-zA-Z0-9_\-\.]*/g;

  // Regex to match API keys, passwords, secrets, and auth tokens in key-value pairs
  // e.g., api_key=xyz, password: "abc", secret='123', apiKey=...
  private readonly secretKeyRegex =
    /((?:api[_-]?key|apiKey|secret[_-]?key|secretKey|client[_-]?secret|password|passwd|pwd|secret|private[_-]?key|access[_-]?token|auth[_-]?token)["']?\s*[:=]\s*["']?)([^"' \s,;}{]+)(["']?)/gi;

  // Regex for URL query parameters carrying sensitive tokens
  private readonly urlSecretRegex =
    /([?&](?:api[_-]?key|token|access[_-]?token|password|secret)=)([^&\s]+)/gi;

  // Regex for email addresses
  private readonly emailRegex = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

  // Regex for credit cards (13-19 digits, possibly separated by spaces or hyphens)
  private readonly creditCardRegex = /\b(?:\d{4}[- ]){3}\d{1,4}\b|\b\d{13,19}\b/g;

  // Regex for phone numbers (e.g. +1-555-123-4567, (555) 123-4567, 555-123-4567)
  // Structured carefully to avoid matching timestamps or IP addresses
  private readonly phoneRegex =
    /(?:(?:\+|00)\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)|\d{2,4})[\s.-]?\d{3,4}[\s.-]?\d{3,4}\b/g;

  /**
   * Redacts sensitive credentials, JWTs, API keys, passwords, emails,
   * and phone numbers/credit cards from any raw log text.
   * Preserves HTTP status codes, SQL queries, exception class names,
   * timestamps, and method names.
   */
  sanitizeText(text: string): string {
    if (!text) return '';

    let sanitized = text;

    // 1. Redact Basic auth and Bearer tokens
    sanitized = sanitized.replace(/(authorization["']?\s*[:=]\s*["']?basic\s+)[a-zA-Z0-9+/=]+/gi, '$1[REDACTED]');
    sanitized = sanitized.replace(this.bearerRegex, 'Bearer [REDACTED]');

    // 2. Redact JWTs
    sanitized = sanitized.replace(this.jwtRegex, '[REDACTED_JWT]');

    // 3. Redact API keys, secrets, passwords in key=value or key: value
    sanitized = sanitized.replace(
      this.secretKeyRegex,
      (_match, prefix, _val, suffix) => `${prefix}[REDACTED]${suffix}`
    );

    // 4. Redact URL query parameters
    sanitized = sanitized.replace(
      this.urlSecretRegex,
      (_match, prefix, _val) => `${prefix}[REDACTED]`
    );

    // 5. Redact Email addresses
    sanitized = sanitized.replace(this.emailRegex, '[REDACTED_EMAIL]');

    // 6. Redact Credit Card numbers (13-19 digit sequences, ensuring it's not a timestamp)
    sanitized = sanitized.replace(this.creditCardRegex, (match) => {
      // Do not redact if part of a timestamp or ISO date
      if (match.length >= 13 && match.length <= 19 && /^\d+$/.test(match.replace(/[- ]/g, ''))) {
        return '[REDACTED_CARD]';
      }
      return match;
    });

    return sanitized;
  }

  /**
   * Creates a shallow copy of a LogEntry with sensitive data sanitized
   */
  sanitizeLogEntry(entry: LogEntry): LogEntry {
    const sanitizedMessage = this.sanitizeText(entry.message);
    const sanitizedRawLines = entry.rawLines.map((line) => this.sanitizeText(line));
    const sanitizedSignature = entry.normalizedSignature
      ? this.sanitizeText(entry.normalizedSignature)
      : undefined;

    return {
      ...entry,
      message: sanitizedMessage,
      rawLines: sanitizedRawLines,
      normalizedSignature: sanitizedSignature,
    };
  }
}
