const SENSITIVE_KEY_PATTERN =
  /token|secret|password|authorization|credential|api[-_]?key|cookie|tokenenc|auth[_-]?tag|\biv\b|prompt|code|content/i;

function scrubString(str) {
  return String(str)
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[REDACTED]')
    .replace(/(Basic\s+)[A-Za-z0-9+/=]+/gi, '$1[REDACTED]')
    .replace(/([?&](?:token|key|secret|password)=)[^&\s]+/gi, '$1[REDACTED]');
}

export function redactSensitiveData(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return scrubString(value);
  if (typeof value !== 'object') return value;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    return {
      name: value.name,
      message: scrubString(value.message),
      code: value.code,
      statusCode: value.statusCode,
    };
  }
  if (depth > 4) return '[Truncated]';
  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveData(item, depth + 1, seen));
  }

  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_KEY_PATTERN.test(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = redactSensitiveData(v, depth + 1, seen);
    }
  }
  return out;
}

export function redactUrl(rawUrl) {
  return scrubString(rawUrl || '');
}

export function logInfo(event, meta = {}) {
  console.info(JSON.stringify({ level: 'info', event, ts: new Date().toISOString(), ...redactSensitiveData(meta) }));
}

export function logWarn(event, meta = {}) {
  console.warn(JSON.stringify({ level: 'warn', event, ts: new Date().toISOString(), ...redactSensitiveData(meta) }));
}

export function logError(event, err, meta = {}) {
  console.error(
    JSON.stringify({
      level: 'error',
      event,
      ts: new Date().toISOString(),
      error: redactSensitiveData(err),
      ...redactSensitiveData(meta),
    })
  );
}
