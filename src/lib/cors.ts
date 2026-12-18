/**
 * Built once as a template. Every response copies it with `new Headers(...)`
 * and the template itself is never mutated, which is measurably cheaper than
 * rebuilding the entries on each response.
 */
const CORS_HEADERS: Headers = new Headers([
  ["Access-Control-Allow-Origin", "*"],
  ["Access-Control-Allow-Methods", "GET, POST, HEAD, OPTIONS"],
  ["Access-Control-Allow-Headers", "Accept, Content-Type, Cache-Control"],
  ["Access-Control-Expose-Headers", "Retry-After"],
  ["Access-Control-Max-Age", "86400"],
]);

/**
 * CORS headers plus `Cache-Control: no-store, max-age=0`: the policy of every
 * DoH answer, errors included, and of the 429 returned by `src/proxy.ts`, so
 * browser-based DoH clients can read all of them.
 */
export function noStoreCorsHeaders(): Headers {
  const headers = new Headers(CORS_HEADERS);
  headers.set("Cache-Control", "no-store, max-age=0");
  return headers;
}

/** `noStoreCorsHeaders()` for a plain-text error body. */
export function textErrorHeaders(): Headers {
  const headers = noStoreCorsHeaders();
  headers.set("Content-Type", "text/plain; charset=utf-8");
  return headers;
}
