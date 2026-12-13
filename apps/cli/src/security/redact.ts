/**
 * Secret redaction for anything persisted to disk (journals, checkpoints)
 * or embedded in event records. Defence in depth: the tool layer already
 * denies reading secret-bearing files (#14), but tool outputs, prompts and
 * errors can still carry credential-shaped strings.
 */
export function redactSecrets(text: string): string {
  if (!text) return text;
  let out = text;
  out = out.replace(
    /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g,
    '[REDACTED PRIVATE KEY]',
  );
  out = out.replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]');
  out = out.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED]');
  out = out.replace(/\b(AKIA[0-9A-Z]{16})\b/g, '[REDACTED]');
  out = out.replace(
    /\b(?:sk-[A-Za-z0-9_-]{8,}|nvapi-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,})\b/g,
    '[REDACTED]',
  );
  out = out.replace(
    /(\b(?:api[_-]?key|secret|token|password|passwd|credential|authorization|auth[_-]?token)\b\s*[:=]\s*)"[^"]*"/gi,
    '$1"[REDACTED]"',
  );
  out = out.replace(
    /(\b(?:api[_-]?key|secret|token|password|passwd|credential|authorization|auth[_-]?token)\b\s*[:=]\s*)[^\s"',]+/gi,
    '$1[REDACTED]',
  );
  // Bounded quantifiers: unbounded [^/\s:]+ backtracks quadratically on
  // long word-char runs with no :// (e.g. a 1MB file of 'a's).
  out = out.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/@\s:]{1,64}:[^/@\s]{1,128}@/g, '$1[REDACTED]@');
  return out;
}

/** Deep-redact strings inside plain objects/arrays; other values pass through. */
export function redactValue(value: unknown): unknown {
  if (typeof value === 'string') return redactSecrets(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item));
  if (value && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactValue(v);
    }
    return out;
  }
  return value;
}
