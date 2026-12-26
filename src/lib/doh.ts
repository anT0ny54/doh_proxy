import { NextResponse, type NextRequest } from "next/server";
import { CLIENT_KEY_HEADER, CONFIG } from "@/lib/config";
import { noStoreCorsHeaders, textErrorHeaders } from "@/lib/cors";
import {
  DNS_MESSAGE,
  isValidDnsResponse,
  MAX_DNS_MESSAGE_SIZE,
  MAX_DNS_RESPONSE_SIZE,
  parseQuery,
  type ParsedQuery,
} from "@/lib/dns";
import { DOH_PROVIDERS } from "@/lib/providers";
import { HAGEZI_UPSTREAMS } from "@/lib/upstreams";

/**
 * Single source of truth: package.json. next.config.ts inlines only the
 * version string (DOH_PROXY_VERSION) instead of bundling the whole file.
 */
export const PROXY_VERSION: string = process.env.DOH_PROXY_VERSION ?? "0.0.0-dev";

const USER_AGENT = `FreeDNS-DoH/${PROXY_VERSION}`;
const MAX_QUERY_STRING_LENGTH = 8_192;
// Longest base64url string that can encode a maximum-size query.
const MAX_ENCODED_QUERY_LENGTH = Math.ceil((MAX_DNS_MESSAGE_SIZE * 4) / 3);
const DEFAULT_TIMEOUT_MS = 2_500;
// A client must deliver its POST body within this window (or the overall
// request deadline, if shorter), so slow senders cannot pin in-flight slots.
const MAX_BODY_READ_MS = 1_000;
// Smallest slice of the budget a failover attempt is given.
const MIN_FAILOVER_SLICE_MS = 750;
const MIN_TIMEOUT_MS = 250;
// An attempt with less budget than this cannot realistically finish (TLS + RTT)
// and would only be recorded as a bogus upstream failure, e.g. when a slow
// client consumed most of the request deadline while sending its POST body.
const MIN_ATTEMPT_TIMEOUT_MS = 100;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const RETRYABLE_UPSTREAM_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
// Statuses that describe the *request* (malformed, too large, unsupported
// media type), not the upstream: every other upstream would answer the same,
// so they are relayed at once instead of being replayed across the failover
// list (which would amplify crafted bad queries).
const REQUEST_REJECTION_STATUSES = new Set([400, 413, 414, 415]);
const STREAM_CANCEL_TIMEOUT_MS = 25;
// A small public instance can be overwhelmed by many simultaneous POST bodies
// or slow upstream connections. Refuse excess work rather than queueing it in
// memory and consuming the entire Node.js process.
export const MAX_IN_FLIGHT_REQUESTS = 32;
// One identified client may hold at most this many of those slots.
export const MAX_IN_FLIGHT_PER_IP = 8;
const BUSY_RETRY_AFTER_SECONDS = 1;
// Upstream Cache-Control max-age is relayed for GET (capped) so clients can
// cache answers; the proxy itself keeps no DNS cache.
const MAX_RELAYED_MAX_AGE_SECONDS = 300;

// Circuit breaker configuration (failover endpoint only). State is per
// runtime instance (best effort), which is enough to avoid hammering an
// upstream that is clearly down. Duration tracking uses performance.now();
// only time-slot-based resolver rotation needs the wall clock.
const CIRCUIT_BREAKER_THRESHOLD = 3;
const CIRCUIT_BREAKER_COOLDOWN_MS = 30_000;
// Failures further apart than this do not accumulate toward the threshold.
const CIRCUIT_BREAKER_FAILURE_WINDOW_MS = 30_000;
// Safety net only: every attempt is bounded by the request deadline (<= 5 s
// maxDuration) and every exit path reports back, so in practice a probe slot is
// always released explicitly. This frees it if that ever fails to happen.
const CIRCUIT_BREAKER_PROBE_TTL_MS = 5_000;

interface UpstreamInput {
  readonly endpoint: string;
}

interface NormalizedDoHUpstream extends UpstreamInput {
  /** Endpoint URL without fragment, used for POST. */
  readonly href: string;
  /** `href` plus "?" or "&", ready for the GET `dns=` parameter. */
  readonly getPrefix: string;
}

interface DoHOptions {
  /**
   * Resolved lazily (with the client key, for per-client rotation) so
   * HEAD/OPTIONS/validation failures never pay for rotation.
   */
  readonly upstreams: readonly UpstreamInput[] | ((clientKey: string | null) => readonly UpstreamInput[]);
  readonly timeoutMs?: number;
  readonly failover?: boolean;
}

interface CircuitBreakerState {
  failures: number;
  lastFailureTime: number;
  /** Owner of the in-flight half-open probe, or 0 when none is active. */
  probeToken: number;
  probeStartedAt: number;
}

interface ProxyState {
  inFlight: number;
  inFlightByIp: Map<string, number>;
  circuitBreakers: Map<string, CircuitBreakerState>;
  rotationCounter: number;
  probeCounter: number;
}

// Kept on globalThis so that if the bundler instantiates this module more than
// once in a process (e.g. one copy per route), the counters and breakers are
// still shared instead of silently split.
const globalStore = globalThis as typeof globalThis & { __dohProxyState?: ProxyState };
const state: ProxyState = (globalStore.__dohProxyState ??= {
  inFlight: 0,
  inFlightByIp: new Map(),
  circuitBreakers: new Map(),
  rotationCounter: 0,
  probeCounter: 0,
});

/**
 * Open = THRESHOLD failures without an intervening success. While open, the
 * breaker blocks traffic during the cooldown and, afterwards, while a half-open
 * probe is in flight. Read-only on purpose: filtering a list of upstreams must
 * not reserve a probe for one that is never actually contacted.
 */
function isCircuitBreakerOpen(endpoint: string): boolean {
  const cb = state.circuitBreakers.get(endpoint);
  if (!cb || cb.failures < CIRCUIT_BREAKER_THRESHOLD) return false;

  const now = performance.now();
  if (now - cb.lastFailureTime < CIRCUIT_BREAKER_COOLDOWN_MS) return true;
  return hasActiveProbe(cb, now);
}

function hasActiveProbe(cb: CircuitBreakerState, now: number): boolean {
  return cb.probeToken !== 0 && now - cb.probeStartedAt < CIRCUIT_BREAKER_PROBE_TTL_MS;
}

/**
 * True when a tripped breaker's half-open probe is held by a different attempt.
 * Such an attempt's verdict must neither clear the probe nor close the breaker:
 * only the probe's own result decides that.
 */
function probeOwnedByAnother(cb: CircuitBreakerState, probeToken: number, now: number): boolean {
  return cb.failures >= CIRCUIT_BREAKER_THRESHOLD && hasActiveProbe(cb, now) && cb.probeToken !== probeToken;
}

/**
 * True while another request holds the probe slot of a tripped breaker. Used
 * when every breaker is open: each upstream is then probed by at most one
 * request at a time instead of by every concurrent request.
 */
function isProbeInFlight(endpoint: string): boolean {
  const cb = state.circuitBreakers.get(endpoint);
  return cb !== undefined && cb.failures >= CIRCUIT_BREAKER_THRESHOLD && hasActiveProbe(cb, performance.now());
}

/**
 * Reserves the half-open probe slot of a tripped breaker right before an
 * attempt starts and returns an ownership token (0 when there is nothing to
 * reserve). Only the owner may later release the slot.
 */
function claimProbe(endpoint: string): number {
  const cb = state.circuitBreakers.get(endpoint);
  if (!cb || cb.failures < CIRCUIT_BREAKER_THRESHOLD) return 0;
  state.probeCounter += 1;
  cb.probeToken = state.probeCounter;
  cb.probeStartedAt = performance.now();
  return cb.probeToken;
}

/**
 * Frees a half-open probe slot after an attempt that ended without a verdict
 * (non-retryable status, wrong content type, invalid body, client gone), but
 * only if this attempt still owns it.
 */
function releaseProbe(endpoint: string, token: number): void {
  if (token === 0) return;
  const cb = state.circuitBreakers.get(endpoint);
  if (cb && cb.probeToken === token) {
    cb.probeToken = 0;
    cb.probeStartedAt = 0;
  }
}

function recordFailure(endpoint: string, probeToken = 0): void {
  const now = performance.now();
  let cb = state.circuitBreakers.get(endpoint);
  if (!cb) {
    cb = { failures: 0, lastFailureTime: 0, probeToken: 0, probeStartedAt: 0 };
    state.circuitBreakers.set(endpoint, cb);
  }

  // Once a breaker is tripped, the active half-open probe owns its next
  // verdict. An older, non-probe request may finish after that probe starts;
  // it must not clear the probe token or restart the cooldown. The probe's
  // own result will either close the breaker or re-open it immediately.
  if (probeOwnedByAnother(cb, probeToken, now)) return;

  // Isolated, old failures expire; a tripped breaker keeps its count so that a
  // failed half-open probe re-opens it immediately.
  if (cb.failures < CIRCUIT_BREAKER_THRESHOLD && now - cb.lastFailureTime > CIRCUIT_BREAKER_FAILURE_WINDOW_MS) {
    cb.failures = 0;
  }
  cb.failures = Math.min(CIRCUIT_BREAKER_THRESHOLD, cb.failures + 1);
  cb.lastFailureTime = now;
  // Only the attempt that reserved a half-open probe may release it.
  releaseProbe(endpoint, probeToken);
}

function recordSuccess(endpoint: string, probeToken = 0): void {
  const cb = state.circuitBreakers.get(endpoint);
  // A success from an older attempt is not the verdict for a newer active
  // half-open probe. Only that probe's owner may close a tripped breaker.
  if (cb && probeOwnedByAnother(cb, probeToken, performance.now())) return;
  state.circuitBreakers.delete(endpoint);
}

function normalize(endpoint: string): NormalizedDoHUpstream {
  const url = new URL(endpoint);
  url.hash = "";
  // An empty query ("https://host/dns-query?") leaves a dangling "?" in href.
  // Strip it so the GET prefix is "https://host/dns-query?" and not "...??".
  const href = url.search === "" ? url.href.replace(/\?$/, "") : url.href;
  return { endpoint, href, getPrefix: `${href}${url.search ? "&" : "?"}` };
}

function isNormalized(upstream: UpstreamInput): upstream is NormalizedDoHUpstream {
  return "getPrefix" in upstream;
}

/**
 * Production upstreams (the fixed providers, the HaGeZi list and any operator
 * override) are normalized once at module load, so requests pass them through.
 * Only ad-hoc endpoints (unit tests) are parsed here. Nothing is memoized: a
 * per-endpoint cache would grow without bound if a caller ever derived
 * endpoints from request data.
 */
function normalizeUpstream(upstream: UpstreamInput): NormalizedDoHUpstream {
  return isNormalized(upstream) ? upstream : normalize(upstream.endpoint);
}

/**
 * Normalizes a whole list without allocating when it already is (the HaGeZi and
 * provider lists are normalized at load, so the common path returns them as is).
 */
function normalizeAll(upstreams: readonly UpstreamInput[]): readonly NormalizedDoHUpstream[] {
  return upstreams.every(isNormalized) ? upstreams : upstreams.map(normalizeUpstream);
}

const NORMALIZED_HAGEZI_UPSTREAMS = HAGEZI_UPSTREAMS.map(normalizeUpstream);

const ROTATED_HAGEZI_UPSTREAMS: readonly (readonly NormalizedDoHUpstream[])[] = NORMALIZED_HAGEZI_UPSTREAMS.map(
  (_, slot) =>
    NORMALIZED_HAGEZI_UPSTREAMS.map(
      (__, offset) => NORMALIZED_HAGEZI_UPSTREAMS[(slot + offset) % NORMALIZED_HAGEZI_UPSTREAMS.length],
    ),
);

/** Operator override (HAGEZI_UPSTREAM_ENDPOINTS), used as given without rotation. */
const OVERRIDE_UPSTREAMS: readonly NormalizedDoHUpstream[] | undefined =
  CONFIG.hageziUpstreamEndpoints.length > 0
    ? CONFIG.hageziUpstreamEndpoints.map((endpoint) => normalizeUpstream({ endpoint }))
    : undefined;
const ROTATION_SLOT_MS = CONFIG.hageziRotationSeconds * 1_000;

/** FNV-1a (32-bit): a cheap, stable spread of client keys over the resolvers. */
function hashKey(key: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Failover order for the primary endpoint (HAGEZI_ROTATION_MODE):
 * - `client` (default): the first choice is derived from the client key, so
 *   load spreads over every resolver while each client keeps a stable,
 *   cache-friendly first choice. Requests without a key round-robin.
 * - `request`: round-robin per request.
 * - `time`: the first choice changes every HAGEZI_ROTATION_SECONDS
 *   (consistent across instances, but one resolver takes all traffic).
 * A valid HAGEZI_UPSTREAM_ENDPOINTS override replaces the rotated list.
 */
export function getHageziUpstreams(clientKey: string | null = null): readonly NormalizedDoHUpstream[] {
  if (OVERRIDE_UPSTREAMS) return OVERRIDE_UPSTREAMS;
  const count = ROTATED_HAGEZI_UPSTREAMS.length;
  const mode = CONFIG.hageziRotationMode;
  let slot: number;
  if (mode === "time") {
    slot = Math.floor(Date.now() / ROTATION_SLOT_MS) % count;
  } else if (mode === "client" && clientKey) {
    slot = hashKey(clientKey) % count;
  } else {
    slot = state.rotationCounter;
    state.rotationCounter = (state.rotationCounter + 1) % count;
  }
  return ROTATED_HAGEZI_UPSTREAMS[slot];
}

function textResponse(message: string, status: number): NextResponse {
  return new NextResponse(message, { status, headers: textErrorHeaders() });
}

function busyResponse(): NextResponse {
  const response = textResponse("DNS proxy busy", 503);
  response.headers.set("Retry-After", String(BUSY_RETRY_AFTER_SECONDS));
  return response;
}

function tryAcquireInFlight(clientKey: string | null): boolean {
  if (state.inFlight >= MAX_IN_FLIGHT_REQUESTS) return false;
  if (clientKey !== null) {
    const current = state.inFlightByIp.get(clientKey) ?? 0;
    if (current >= MAX_IN_FLIGHT_PER_IP) return false;
    state.inFlightByIp.set(clientKey, current + 1);
  }
  state.inFlight += 1;
  return true;
}

function releaseInFlight(clientKey: string | null): void {
  state.inFlight = Math.max(0, state.inFlight - 1);
  if (clientKey === null) return;
  const current = state.inFlightByIp.get(clientKey) ?? 0;
  if (current <= 1) state.inFlightByIp.delete(clientKey);
  else state.inFlightByIp.set(clientKey, current - 1);
}

/**
 * Cancels a stream or reader but never waits longer than
 * STREAM_CANCEL_TIMEOUT_MS for it to settle. Never rejects; resolves `true`
 * when the cancellation settled in time.
 */
async function cancelBestEffort(target: { cancel(): Promise<void> }): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    let cancellation: Promise<void>;
    try {
      cancellation = Promise.resolve(target.cancel());
    } catch {
      // A custom or already-invalid stream can throw before returning a promise.
      // Cancellation is best effort; the caller must still return its response.
      return false;
    }

    return await Promise.race([
      cancellation.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), STREAM_CANCEL_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface ValidatedQuery {
  readonly body: Uint8Array;
  readonly parsed: ParsedQuery;
}

const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/**
 * True when the unused pad bits of the final character are zero. Equivalent to
 * re-encoding the decoded bytes and comparing, without allocating: a remainder
 * of 2 leaves 4 unused bits in the last character, a remainder of 3 leaves 2.
 */
function hasCanonicalTail(value: string): boolean {
  const remainder = value.length % 4;
  if (remainder === 0) return true;
  const last = BASE64URL_ALPHABET.indexOf(value[value.length - 1]);
  return remainder === 2 ? (last & 0x0f) === 0 : (last & 0x03) === 0;
}

/**
 * Decodes the RFC 8484 `dns` parameter. DoH requires unpadded base64url, and
 * non-zero unused pad bits are rejected so each DNS message has one accepted
 * URL representation. The length check bounds work up front, and parseQuery()
 * enforces the decoded 4 KiB query cap.
 */
function decodeBase64Url(value: string): { readonly encoded: string; readonly query: ValidatedQuery } | null {
  if (!value || value.length > MAX_ENCODED_QUERY_LENGTH || !BASE64URL.test(value) || value.length % 4 === 1) return null;
  if (!hasCanonicalTail(value)) return null;

  const body = Buffer.from(value, "base64url");
  const parsed = parseQuery(body);
  return parsed === null ? null : { encoded: value, query: { body, parsed } };
}

interface QueryUrl {
  readonly search: string;
  readonly searchParams: URLSearchParams;
}

function validateGet(url: QueryUrl): { readonly dnsParam: string; readonly query: ValidatedQuery } | NextResponse {
  // `url.search` includes the leading "?".
  if (url.search.length > MAX_QUERY_STRING_LENGTH + 1) return textResponse("Query string too long", 414);

  const dnsValues = url.searchParams.getAll("dns");
  if (dnsValues.length !== 1) return textResponse("Invalid DNS message", 400);

  const decoded = decodeBase64Url(dnsValues[0]);
  if (decoded === null) return textResponse("Invalid DNS message", 400);

  // Forward the same canonical unpadded form to the upstream.
  return { dnsParam: decoded.encoded, query: decoded.query };
}

/** Lower-cased media type of a Content-Type value, without parameters. */
function mediaType(value: string | null): string | undefined {
  return value?.split(";", 1)[0].trim().toLowerCase();
}

/** Parse the HTTP Content-Length grammar (decimal digits only). */
function parseContentLength(value: string): number | undefined {
  const digits = value.trim();
  if (!/^\d+$/.test(digits)) return undefined;

  // The body caps are small. Avoid numeric overflow for enormous decimal
  // values while preserving their only relevant property: they exceed either
  // permitted body size. Leading zeroes remain valid and are normalized first.
  const canonical = digits.replace(/^0+(?=\d)/, "");
  if (canonical.length > 15) return Number.MAX_SAFE_INTEGER;
  return Number(canonical);
}

function concatChunks(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

async function readPostBody(request: NextRequest, deadline: number): Promise<ValidatedQuery | NextResponse> {
  const contentType = mediaType(request.headers.get("content-type"));
  if (contentType !== DNS_MESSAGE) return textResponse("Unsupported Content-Type", 415);

  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const size = parseContentLength(contentLength);
    if (size === undefined || size < 12) return textResponse("Invalid DNS message", 400);
    if (size > MAX_DNS_MESSAGE_SIZE) return textResponse("Payload too large", 413);
  }

  if (!request.body) return textResponse("Invalid DNS message", 400);

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  // One timer for the whole body instead of one per chunk. The rejection is
  // pre-handled: it can fire while a best-effort cancel is still awaited, after
  // the loop has stopped racing against it, and must not become unhandled.
  const timeoutToken = {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(timeoutToken), Math.max(0, deadline - performance.now()));
  });
  expired.catch(() => {});

  try {
    for (;;) {
      if (deadline - performance.now() <= 0) {
        await cancelBestEffort(reader);
        return textResponse("Request body timeout", 408);
      }

      try {
        const result = await Promise.race([reader.read(), expired]);

        if (result.done) break;

        const nextTotal = total + result.value.byteLength;
        if (nextTotal > MAX_DNS_MESSAGE_SIZE) {
          await cancelBestEffort(reader);
          return textResponse("Payload too large", 413);
        }

        chunks.push(result.value);
        total = nextTotal;
      } catch (error) {
        await cancelBestEffort(reader);
        if (error === timeoutToken) return textResponse("Request body timeout", 408);
        // The client's body stream failed (e.g. the upload was aborted). Answer
        // instead of letting the error escape the handler as an unhandled 500.
        return textResponse("Request body error", 400);
      }
    }
  } finally {
    clearTimeout(timer);
    try {
      reader.releaseLock();
    } catch {
      // A best-effort cancellation may still be settling a pending read.
    }
  }

  const body = chunks.length === 1 ? chunks[0] : concatChunks(chunks, total);
  const parsed = parseQuery(body);
  if (parsed === null) return textResponse("Invalid DNS message", 400);
  return { body, parsed };
}

function cancelResponseBody(response: Response): void {
  if (response.body) void cancelBestEffort(response.body);
}

/**
 * Discarding a response must also stop its fetch attempt. Stream cancellation
 * is deliberately best-effort and may not settle, while the attempt deadline
 * is cleared as soon as this branch continues; abort first so a stalled body
 * cannot leave the underlying upstream request running without a deadline.
 */
function discardUpstreamResponse(response: Response, attempt: AbortController): void {
  attempt.abort();
  cancelResponseBody(response);
}

async function readResponseBody(response: Response): Promise<Uint8Array | null> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null) {
    const size = parseContentLength(contentLength);
    if (size === undefined || size > MAX_DNS_RESPONSE_SIZE) {
      cancelResponseBody(response);
      return null;
    }
  }

  if (!response.body) return new Uint8Array(0);

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  // Keep the lock while a best-effort cancel may still be settling; only a
  // fully settled stream may have its lock released.
  let settled = false;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        settled = true;
        break;
      }

      const nextTotal = total + value.byteLength;
      if (nextTotal > MAX_DNS_RESPONSE_SIZE) {
        settled = await cancelBestEffort(reader);
        return null;
      }

      chunks.push(value);
      total = nextTotal;
    }
  } catch (error) {
    // A rejected read has settled too: there is no pending read left to protect
    // from releaseLock(). The caller records the upstream failure and fails
    // over, but the errored stream must not remain locked until garbage collection.
    settled = true;
    throw error;
  } finally {
    if (settled) {
      try {
        reader.releaseLock();
      } catch {
        // A best-effort cancellation may still be settling a pending read.
      }
    }
  }

  if (chunks.length === 1) return chunks[0];
  return concatChunks(chunks, total);
}

/**
 * TypeScript 6 models Uint8Array as possibly backed by SharedArrayBuffer,
 * while fetch()/NextResponse BodyInit requires an ArrayBuffer in this context.
 * Copying into a fresh ArrayBuffer (only when needed) satisfies those types.
 */
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes.buffer;
  }

  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

// The header sets are constant per method. fetch() copies the headers it is
// given, so one shared Headers object per method is safe to reuse across attempts.
const GET_UPSTREAM_HEADERS = new Headers({ Accept: DNS_MESSAGE, "User-Agent": USER_AGENT });
const POST_UPSTREAM_HEADERS = new Headers({
  Accept: DNS_MESSAGE,
  "User-Agent": USER_AGENT,
  "Content-Type": DNS_MESSAGE,
});

/**
 * One upstream attempt. `signal` is the attempt's own AbortController signal:
 * the deadline timer and a client disconnect both abort it, and it stays
 * attached to the response body, so reading the body is bounded by the same
 * deadline. The deadline is an AbortController + timer owned by the caller
 * rather than AbortSignal.timeout(): the timer callback holds the controller,
 * so the deadline cannot be garbage-collected before it fires.
 */
function fetchUpstream(
  method: string,
  upstream: NormalizedDoHUpstream,
  dnsSearch: string | undefined,
  body: ArrayBuffer | undefined,
  signal: AbortSignal,
): Promise<Response> {
  return fetch(dnsSearch === undefined ? upstream.href : upstream.getPrefix + dnsSearch, {
    method,
    headers: body === undefined ? GET_UPSTREAM_HEADERS : POST_UPSTREAM_HEADERS,
    body,
    signal,
    cache: "no-store",
    redirect: "error",
  });
}

/**
 * Finds Cache-Control directives without treating commas inside quoted
 * extension values as separators. Returns the max-age as canonical decimal
 * digits, or null when the answer must not be cached: malformed quoting, no
 * max-age, a malformed max-age, or max-age occurring more than once with
 * different values (RFC 9111 section 4.2.1 treats conflicting freshness values
 * as invalid, so none is trusted). Identical duplicates are not a conflict.
 * no-cache/no-store always win.
 */
function parseCacheControlMaxAge(cacheControl: string): string | null {
  let start = 0;
  let quoted = false;
  let escaped = false;
  let maxAge: string | null = null;

  for (let offset = 0; offset <= cacheControl.length; offset += 1) {
    const character = cacheControl[offset];
    if (offset === cacheControl.length || (character === "," && !quoted)) {
      const directive = cacheControl.slice(start, offset).trim();
      start = offset + 1;

      if (!directive) continue;
      const equals = directive.indexOf("=");
      const name = (equals < 0 ? directive : directive.slice(0, equals)).trim().toLowerCase();
      if (name === "no-store" || name === "no-cache") return null;
      if (name === "max-age") {
        // Every occurrence is validated, not only the first: a malformed later
        // max-age makes the freshness information invalid.
        const value = equals < 0 ? "" : directive.slice(equals + 1).trim();
        if (!/^\d+$/.test(value)) return null;
        const canonical = value.replace(/^0+(?=\d)/, "");
        if (maxAge !== null && maxAge !== canonical) return null;
        maxAge = canonical;
      }
      continue;
    }

    if (quoted) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') quoted = false;
    } else if (character === '"') {
      quoted = true;
    }
  }

  return quoted || escaped ? null : maxAge;
}

/**
 * Remaining freshness (seconds, capped) to relay from an upstream response:
 * Cache-Control max-age minus the Age the answer has already spent in an
 * upstream cache. 0 means "do not cache".
 */
function relayedMaxAge(cacheControl: string | null, age: string | null): number {
  if (!cacheControl) return 0;
  const maxAgeValue = parseCacheControlMaxAge(cacheControl);
  if (maxAgeValue === null) return 0;
  // A present but malformed Age ("1e9", "-1", "12 34") is untrustworthy, so the
  // answer is not cached at all rather than relayed with its full max-age.
  const ageValue = age === null ? "0" : age.trim();
  if (!/^\d+$/.test(ageValue)) return 0;
  // Values up to 15 digits are exact as Numbers, so the common case skips BigInt.
  // Both directives use decimal delta-seconds with no digit-count limit: longer
  // values take the exact BigInt path, and only the small, capped result becomes
  // a Number.
  if (maxAgeValue.length <= 15 && ageValue.length <= 15) {
    const remaining = Number(maxAgeValue) - Number(ageValue);
    return remaining <= 0 ? 0 : Math.min(remaining, MAX_RELAYED_MAX_AGE_SECONDS);
  }
  const remaining = BigInt(maxAgeValue) - BigInt(ageValue);
  if (remaining <= 0n) return 0;
  return remaining > BigInt(MAX_RELAYED_MAX_AGE_SECONDS) ? MAX_RELAYED_MAX_AGE_SECONDS : Number(remaining);
}

export async function proxyRequest(request: NextRequest, options: DoHOptions): Promise<NextResponse> {
  // RFC 9110: a 204 response must not include Content-Length. Other methods
  // never get here: the routes export only GET/POST/HEAD/OPTIONS, and the
  // Next.js router answers 405 for anything else.
  if (request.method === "OPTIONS" || request.method === "HEAD") {
    return new NextResponse(null, { status: 204, headers: noStoreCorsHeaders() });
  }

  // Set (or removed) by src/proxy.ts on every request, so it is trustworthy.
  const clientKey = request.headers.get(CLIENT_KEY_HEADER);
  if (!tryAcquireInFlight(clientKey)) return busyResponse();

  try {
    return await proxyRequestInternal(request, options, clientKey);
  } finally {
    releaseInFlight(clientKey);
  }
}

async function proxyRequestInternal(
  request: NextRequest,
  options: DoHOptions,
  clientKey: string | null,
): Promise<NextResponse> {
  let query: ValidatedQuery;
  let dnsParam: string | undefined;
  const timeout = Math.max(MIN_TIMEOUT_MS, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  // Wall-clock corrections must not extend or truncate an in-flight request.
  const startedAt = performance.now();
  const deadline = startedAt + timeout;

  if (request.method === "GET") {
    const validation = validateGet(request.nextUrl ?? new URL(request.url));
    if (validation instanceof NextResponse) return validation;
    dnsParam = validation.dnsParam;
    query = validation.query;
  } else {
    const bodyResult = await readPostBody(request, Math.min(deadline, startedAt + MAX_BODY_READ_MS));
    if (bodyResult instanceof NextResponse) return bodyResult;
    query = bodyResult;
  }

  // `failover` (the default, used by the HaGeZi list) enables the circuit
  // breaker, sequential failover and the probe limits below, even when only one
  // upstream is configured. Provider routes (failover: false) keep no breaker
  // state and always try their single fixed upstream.
  const failover = options.failover !== false;
  const configured = typeof options.upstreams === "function" ? options.upstreams(clientKey) : options.upstreams;
  // Drop upstreams whose breaker is open. When *all* of them are open, keep
  // probing (a probe is what lets a recovered upstream close its breaker, and a
  // dead-looking upstream may still answer), but each upstream is probed by at
  // most one request at a time instead of by every concurrent request. Provider
  // routes try exactly one upstream, so only that one is normalized.
  let upstreams: readonly NormalizedDoHUpstream[];
  let probeAll = false;
  if (failover) {
    const all = normalizeAll(configured);
    // With no breaker tracked at all (the healthy steady state) nothing needs filtering.
    const available = state.circuitBreakers.size === 0
      ? all
      : all.filter((upstream) => !isCircuitBreakerOpen(upstream.endpoint));
    probeAll = available.length === 0;
    upstreams = probeAll ? all : available;
  } else {
    // Provider routes pass exactly one upstream, so the common case reuses the
    // caller's array instead of copying it on every request.
    upstreams = normalizeAll(configured.length > 1 ? configured.slice(0, 1) : configured);
  }

  // Copy the POST body into a fresh ArrayBuffer once per request, and
  // pre-encode the GET dns parameter once, instead of per attempt.
  const postBody = request.method === "POST" ? toArrayBuffer(query.body) : undefined;
  // dnsParam matched BASE64URL ([A-Za-z0-9_-]), so it needs no URL encoding.
  const dnsSearch = dnsParam === undefined ? undefined : `dns=${dnsParam}`;

  // Last definite upstream rejection (non-200 status) seen across attempts. A
  // later timeout or invalid body does not erase it; it is relayed only if no
  // upstream ends up answering.
  let lastRejectedStatus: number | undefined;

  for (let index = 0; index < upstreams.length; index += 1) {
    const upstream = upstreams[index];
    // An earlier attempt may have taken a while, and another request may have
    // claimed this upstream's half-open probe in the meantime.
    if (failover && (probeAll ? isProbeInFlight(upstream.endpoint) : isCircuitBreakerOpen(upstream.endpoint))) {
      continue;
    }
    // Share what is left of the budget across the attempts still to come, so
    // time saved by fast failures flows to later upstreams (the last one gets
    // everything that remains).
    const remaining = deadline - performance.now();
    const share = failover
      ? Math.max(MIN_FAILOVER_SLICE_MS, Math.floor(remaining / (upstreams.length - index)))
      : remaining;
    const attemptTimeout = Math.min(remaining, share);
    if (attemptTimeout < MIN_ATTEMPT_TIMEOUT_MS) break;

    const probe = failover ? claimProbe(upstream.endpoint) : 0;
    // Kept active until the response body has been consumed (see fetchUpstream).
    const attempt = new AbortController();
    const timer = setTimeout(() => attempt.abort(), attemptTimeout);
    // A client disconnect aborts the attempt. A listener, removed in `finally`,
    // replaces AbortSignal.any(): that composite signal costs several microseconds
    // per attempt and only ever forwarded this one event.
    const clientSignal = request.signal;
    const abortOnClientGone = () => attempt.abort();
    if (clientSignal?.aborted) attempt.abort();
    else clientSignal?.addEventListener("abort", abortOnClientGone, { once: true });
    try {
      const result = await fetchUpstream(request.method, upstream, dnsSearch, postBody, attempt.signal);

      // Only availability problems (timeouts, network errors, retryable
      // upstream statuses and non-DNS 200 answers) count toward the breaker.
      // Client-influenced outcomes (upstream 4xx, oversized or otherwise
      // invalid bodies) must not let one caller take an upstream offline for
      // everybody.
      if (result.status !== 200) {
        discardUpstreamResponse(result, attempt);
        if (RETRYABLE_UPSTREAM_STATUSES.has(result.status)) {
          if (failover) recordFailure(upstream.endpoint, probe);
          continue;
        }
        if (REQUEST_REJECTION_STATUSES.has(result.status)) {
          releaseProbe(upstream.endpoint, probe);
          return textResponse("DNS upstream rejected request", result.status);
        }
        // A non-retryable status (403 from an egress-IP block, 404 from a
        // misconfigured node, ...) says nothing about the *next* upstream, so
        // keep failing over and only relay the status if nothing else answers.
        // Only 4xx/5xx statuses are retained; others fall back to 502.
        lastRejectedStatus = result.status >= 400 && result.status <= 599 ? result.status : 502;
        releaseProbe(upstream.endpoint, probe);
        continue;
      }

      // A 200 that is not a DNS message (captive portal, CDN error page,
      // misrouted node) does not depend on the client's query, so it counts
      // as an availability failure.
      const contentType = mediaType(result.headers.get("content-type"));
      if (contentType !== DNS_MESSAGE) {
        discardUpstreamResponse(result, attempt);
        if (failover) recordFailure(upstream.endpoint, probe);
        continue;
      }

      // readResponseBody cancels the stream itself on its early-exit paths. An
      // invalid body can be provoked by a crafted query, so it never counts
      // against the breaker.
      const responseBody = await readResponseBody(result);
      if (responseBody === null) {
        // Oversized or malformed-length bodies are rejected before they are
        // fully consumed. A timed-out cancellation must not outlive the
        // attempt's request deadline.
        attempt.abort();
        releaseProbe(upstream.endpoint, probe);
        continue;
      }
      if (!isValidDnsResponse(responseBody, query.parsed)) {
        releaseProbe(upstream.endpoint, probe);
        continue;
      }

      if (failover) recordSuccess(upstream.endpoint, probe);

      const headers = noStoreCorsHeaders();
      headers.set("Content-Type", DNS_MESSAGE);
      // No Content-Length is set: Next.js discards a Content-Length from a route
      // handler (send-response.js) and frames the body as chunked anyway.
      if (request.method === "GET") {
        const maxAge = relayedMaxAge(result.headers.get("cache-control"), result.headers.get("age"));
        if (maxAge > 0) headers.set("Cache-Control", `private, max-age=${maxAge}`);
      }
      return new NextResponse(toArrayBuffer(responseBody), { status: 200, headers });
    } catch {
      if (request.signal?.aborted) {
        // The client disconnected: stop failing over without blaming the
        // upstream or holding its half-open circuit-breaker probe slot.
        releaseProbe(upstream.endpoint, probe);
        break;
      }
      // Network errors and timeouts are retryable; try the next fixed upstream.
      if (failover) recordFailure(upstream.endpoint, probe);
    } finally {
      clearTimeout(timer);
      clientSignal?.removeEventListener("abort", abortOnClientGone);
    }
  }

  if (lastRejectedStatus !== undefined) return textResponse("DNS upstream rejected request", lastRejectedStatus);
  return textResponse("DNS upstream unavailable", 502);
}

// Fixed provider routes are a single upstream without failover, so their
// options are immutable: built once here instead of on every request.
const PROVIDER_OPTIONS = new Map<string, DoHOptions>(
  DOH_PROVIDERS.map((provider) => [provider.id, { upstreams: [normalizeUpstream(provider)], failover: false }]),
);

export async function handleDoH(request: NextRequest, providerId: string): Promise<NextResponse> {
  const options = PROVIDER_OPTIONS.get(providerId);
  // Defensive only: the router already answers 404 for unknown ids
  // (generateStaticParams + dynamicParams = false), so this never runs there.
  if (!options) return textResponse("Not Found", 404);

  return proxyRequest(request, options);
}

// Immutable like PROVIDER_OPTIONS: built once instead of on every request.
const HAGEZI_OPTIONS: DoHOptions = { upstreams: getHageziUpstreams, failover: true };

export async function handleHageziDoH(request: NextRequest): Promise<NextResponse> {
  return proxyRequest(request, HAGEZI_OPTIONS);
}
