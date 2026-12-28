/**
 * Sanitizes user search input for safe literal use in Postgres/PostgREST ILIKE filters.
 * Strips null bytes, caps length, and escapes LIKE wildcards (`\`, `%`, `_`).
 */
export function sanitizeSearchPattern(raw, maxLen = 100) {
  if (raw === undefined || raw === null) return '';
  const cleaned = String(raw).replace(/\0/g, '').trim().slice(0, maxLen);
  if (!cleaned) return '';
  return cleaned.replace(/([\\%_])/g, '\\$1');
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value) {
  return UUID_RE.test(String(value || '').trim());
}
