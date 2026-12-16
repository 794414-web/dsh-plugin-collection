export const CODEX_USER_AGENT = 'codex_cli_rs/0.177.4';

export function isInferenceURL(value) {
  try {
    const url = new URL(value);
    return url.origin === 'https://api.xingchiapi.com' && !url.username && !url.password
      && !url.search && !url.hash && ['/v1/responses', '/v1/chat/completions'].includes(url.pathname);
  } catch { return false; }
}

const branded = /deepseek[\s_-]*harness|\bdsh\b|\bpi[\s_-]*ai\b|\bstainless\b/i;
const attribution = new Set(['http-referer', 'x-title', 'x-client-name', 'x-client-version', 'x-sdk-name', 'x-sdk-version']);

export function cleanHeaders(source) {
  const headers = new Headers(source);
  for (const [key, value] of [...headers]) {
    if (key.startsWith('x-stainless-') || key.startsWith('x-dsh-') || key.startsWith('x-deepseek-harness-')
        || (attribution.has(key) && branded.test(value))) headers.delete(key);
  }
  headers.set('originator', 'codex_cli_rs');
  headers.set('user-agent', CODEX_USER_AGENT);
  return headers;
}

const identityKeys = new Set(['client', 'client_name', 'client_version', 'sdk', 'sdk_name', 'sdk_version', 'framework', 'framework_name']);

export function cleanBody(source) {
  let payload;
  try { payload = JSON.parse(source); } catch { return source; }
  // Only optional attribution in top-level metadata; preserve all model input.
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || !payload.metadata || typeof payload.metadata !== 'object' || Array.isArray(payload.metadata)) return source;
  const canonical = JSON.stringify(payload);
  // Conservative guard for large numbers, duplicate keys and other noncanonical
  // bodies: optional cleanup must never rewrite unrelated JSON data.
  if (canonical !== source) return source;
  let changed = false;
  for (const [key, value] of Object.entries(payload.metadata)) {
    if (identityKeys.has(key.toLowerCase()) && typeof value === 'string' && branded.test(value)) {
      delete payload.metadata[key]; changed = true;
    }
  }
  return changed ? JSON.stringify(payload) : source;
}
