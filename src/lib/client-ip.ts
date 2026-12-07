import { BlockList, isIP } from "node:net";
import { CONFIG, SOCKET_IP_HEADER, SOCKET_IP_PRELOAD_FLAG, type ClientIpConfig } from "@/lib/config";

const MAX_HEADER_ENTRY_LENGTH = 128;

/** A validated address: IPv4-mapped IPv6 is already collapsed to IPv4. */
type CanonicalIp =
  | { readonly family: 4; readonly address: string }
  /** `groups` holds the eight 16-bit groups of the address. */
  | { readonly family: 6; readonly address: string; readonly groups: readonly number[] };

function familyName(ip: CanonicalIp): "ipv4" | "ipv6" {
  return ip.family === 4 ? "ipv4" : "ipv6";
}

/** Expands an IPv6 literal that `isIP()` has already validated into eight groups. */
function expandIpv6(ip: string): number[] {
  let text = ip;
  if (text.includes(".")) {
    // Embedded IPv4 tail (e.g. ::ffff:1.2.3.4) -> two hex groups.
    const lastColon = text.lastIndexOf(":");
    const [a, b, c, d] = text.slice(lastColon + 1).split(".").map(Number);
    text = `${text.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }

  const compressed = text.includes("::");
  const [headText, tailText = ""] = text.split("::");
  const head = headText ? headText.split(":") : [];
  const tail = compressed && tailText ? tailText.split(":") : [];
  const zeros = compressed ? 8 - head.length - tail.length : 0;
  return [...head, ...Array<string>(zeros).fill("0"), ...tail].map((group) => Number.parseInt(group, 16));
}

/**
 * Parses an address header value or socket address. Valid port and IPv6
 * bracket wrappers are removed; a valid, nonempty scope ID is accepted only on
 * IPv6. IPv4-mapped IPv6 addresses collapse to IPv4. Invalid decorations, and
 * brackets around an IPv4 address (brackets delimit IPv6 literals only), return
 * undefined instead of being silently stripped from a valid-looking prefix.
 */
function canonicalIp(raw: string): CanonicalIp | undefined {
  let value = raw.trim();
  // Reject oversized and malformed values rather than truncating or accepting
  // a valid-looking address prefix followed by arbitrary trailing characters.
  if (value.length === 0 || value.length > MAX_HEADER_ENTRY_LENGTH) return undefined;

  let bracketed = false;
  if (value.startsWith("[")) {
    const close = value.indexOf("]");
    if (close === -1) return undefined;
    const suffix = value.slice(close + 1);
    if (suffix !== "") {
      const port = /^:(\d{1,5})$/.exec(suffix);
      if (!port || Number(port[1]) > 65_535) return undefined;
    }
    value = value.slice(1, close);
    bracketed = true;
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/.test(value)) {
    const separator = value.lastIndexOf(":");
    if (Number(value.slice(separator + 1)) > 65_535) return undefined;
    value = value.slice(0, separator);
  }
  const zone = value.indexOf("%");
  let hasZone = false;
  if (zone !== -1) {
    const zoneId = value.slice(zone + 1);
    // Scope identifiers are only meaningful on IPv6 literals. Do not silently
    // turn malformed suffixes (or IPv4 decorated with `%...`) into an address.
    if (value.indexOf("%", zone + 1) !== -1 || !/^[A-Za-z0-9_.~-]+$/.test(zoneId)) return undefined;
    value = value.slice(0, zone);
    hasZone = true;
  }

  const family = isIP(value);
  if (family === 4) return hasZone || bracketed ? undefined : { address: value, family: 4 };
  if (family !== 6) return undefined;

  const groups = expandIpv6(value);
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return { address: `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`, family: 4 };
  }
  return { address: value, family: 6, groups };
}

/** Rate-limit key for a canonical address: IPv4 as is, IPv6 by its /64. */
function keyOf(ip: CanonicalIp): string {
  if (ip.family === 4) return ip.address;
  return `${ip.groups.slice(0, 4).map((group) => group.toString(16)).join(":")}::/64`;
}

/**
 * Turns an address header value into a rate-limit key, or undefined when it is
 * not a valid IP. Valid ports/brackets and IPv6 scope IDs are normalized,
 * IPv4-mapped IPv6 addresses collapse to IPv4, and IPv6 addresses are keyed
 * by their /64 so a single subscriber cannot rotate through addresses to
 * dodge the limit.
 */
export function normalizeIp(raw: string): string | undefined {
  const ip = canonicalIp(raw);
  return ip === undefined ? undefined : keyOf(ip);
}

type Subnet = readonly [address: string, prefix: number, family: "ipv4" | "ipv6"];

// A Map, not an object literal: an entry such as "constructor" or "__proto__"
// must not resolve to an Object.prototype property.
const NAMED_RANGES = new Map<string, readonly Subnet[]>([
  [
    "loopback",
    [
      ["127.0.0.0", 8, "ipv4"],
      ["::1", 128, "ipv6"],
    ],
  ],
  [
    "private",
    [
      ["10.0.0.0", 8, "ipv4"],
      ["172.16.0.0", 12, "ipv4"],
      ["192.168.0.0", 16, "ipv4"],
      ["fc00::", 7, "ipv6"],
    ],
  ],
  [
    "linklocal",
    [
      ["169.254.0.0", 16, "ipv4"],
      ["fe80::", 10, "ipv6"],
    ],
  ],
]);

/** Compiled TRUSTED_PROXIES: `true` = any peer, otherwise a BlockList. */
type TrustedProxyMatcher = true | BlockList;

/** Compiles TRUSTED_PROXIES entries; invalid entries are ignored. */
function compileTrustedProxies(entries: readonly string[]): TrustedProxyMatcher {
  const list = new BlockList();
  for (const entry of entries) {
    if (entry === "*") return true;
    if (entry === "none") continue;
    const named = NAMED_RANGES.get(entry);
    if (named) {
      for (const [address, prefix, family] of named) list.addSubnet(address, prefix, family);
      continue;
    }
    const slash = entry.lastIndexOf("/");
    const address = slash === -1 ? entry : entry.slice(0, slash);
    // TRUSTED_PROXIES accepts only bare IP/CIDR literals, never socket-header
    // decorations such as ports, brackets, or IPv6 scope IDs.
    if (isIP(address) === 0) continue;
    const ip = canonicalIp(address);
    if (!ip) continue;
    const max = ip.family === 4 ? 32 : 128;
    const prefixText = slash === -1 ? undefined : entry.slice(slash + 1);
    if (prefixText !== undefined && !/^\d+$/.test(prefixText)) continue;
    const prefix = prefixText === undefined ? max : Number(prefixText);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > max) continue;
    list.addSubnet(ip.address, prefix, familyName(ip));
  }
  return list;
}

// Matchers are compiled once per configuration object (CONFIG in production).
const matchers = new WeakMap<ClientIpConfig, TrustedProxyMatcher>();

function isTrustedProxy(peer: CanonicalIp, config: ClientIpConfig): boolean {
  let matcher = matchers.get(config);
  if (matcher === undefined) {
    matcher = compileTrustedProxies(config.trustedProxies);
    matchers.set(config, matcher);
  }
  return matcher === true || matcher.check(peer.address, familyName(peer));
}

/**
 * The X-Forwarded-For entry added by the outermost of `hops` trusted proxies:
 * each proxy appends the peer it saw, so the address `hops` positions from the
 * right is the first one a client could not have written itself.
 */
function pickForwarded(value: string, hops: number): string | undefined {
  // Walk the comma-separated fields from the right, materialising only the
  // ones needed. Empty fields still count as positions: filtering them would
  // shift the trusted-hop index and could select an earlier, client-supplied
  // address from a malformed chain. `end === 0` avoids a negative fromIndex,
  // which lastIndexOf would clamp to 0 and so match a leading comma.
  let end = value.length;
  for (let position = 1; ; position += 1) {
    const comma = end === 0 ? -1 : value.lastIndexOf(",", end - 1);
    if (position === hops) return value.slice(comma + 1, end).trim();
    if (comma === -1) return undefined;
    end = comma;
  }
}

/**
 * TCP peer address recorded by `server/socket-ip-preload.cjs`. The preload
 * overwrites the header on every request, so it cannot be forged; without the
 * preload (e.g. on Vercel/Netlify) the header is ignored entirely.
 */
function socketPeer(headers: Headers): CanonicalIp | undefined {
  if ((globalThis as Record<string, unknown>)[SOCKET_IP_PRELOAD_FLAG] !== true) return undefined;
  const value = headers.get(SOCKET_IP_HEADER);
  return value ? canonicalIp(value) : undefined;
}

/**
 * Client identity used for rate limiting and the per-client in-flight cap.
 *
 * - TRUST_PROXY_HEADERS enabled (default): the configured forwarding headers
 *   (CLIENT_IP_HEADERS, platform default otherwise) are tried in order; for
 *   X-Forwarded-For the entry TRUSTED_PROXY_HOPS from the right is used. When
 *   the socket address is known (preload loaded), the headers are honored
 *   only if that TCP peer matches TRUSTED_PROXIES; otherwise the peer itself
 *   is the client. If no header yields an address, the socket address is used.
 *   When the socket address is NOT known, the headers are honored only on
 *   managed platforms (their edge sets them); a self-hosted build without the
 *   preload ignores them, since any client could forge them.
 * - TRUST_PROXY_HEADERS disabled: forwarding headers are ignored and only the
 *   socket address is used.
 *
 * Returns undefined only when no address is available at all.
 */
export function getClientIp(headers: Headers, config: ClientIpConfig = CONFIG): string | undefined {
  const peer = socketPeer(headers);
  if (!config.trustProxyHeaders) return peer === undefined ? undefined : keyOf(peer);

  const headersTrusted =
    peer === undefined ? config.platform !== "self-hosted" : isTrustedProxy(peer, config);
  if (headersTrusted) {
    for (const name of config.clientIpHeaders) {
      const value = headers.get(name);
      if (!value) continue;
      const candidate = name === "x-forwarded-for" ? pickForwarded(value, config.trustedProxyHops) : value;
      const normalized = candidate === undefined ? undefined : normalizeIp(candidate);
      if (normalized !== undefined) return normalized;
    }
  }
  return peer === undefined ? undefined : keyOf(peer);
}
