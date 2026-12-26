/**
 * Environment-driven configuration (src/lib/config.ts) and client identity
 * (src/lib/client-ip.ts). Configuration is parsed once per module instance;
 * suites load fresh instances after changing process.env.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { dnsAnswer, getRequest } from "./lib/dns-fixtures.mjs";
import { importDoh, importSource } from "./lib/transpile-source.mjs";

const config = await importSource("lib/config.ts");
const clientIp = await importSource("lib/client-ip.ts");

const DEFAULT_IDENTITY = {
  trustProxyHeaders: true,
  clientIpHeaders: ["x-forwarded-for"],
  trustedProxyHops: 1,
  trustedProxies: ["loopback", "private"],
};

test("defaults: trust on (loopback/private peers), 100/min, self-hosted X-Forwarded-For, per-client rotation", () => {
  const loaded = config.loadConfig({});
  assert.equal(loaded.trustProxyHeaders, true);
  assert.equal(loaded.rateLimitPerMinute, 100);
  assert.equal(loaded.platform, "self-hosted");
  assert.deepEqual(loaded.clientIpHeaders, ["x-forwarded-for"]);
  assert.equal(loaded.trustedProxyHops, 1);
  assert.deepEqual(loaded.trustedProxies, ["loopback", "private"]);
  assert.equal(loaded.hageziRotationSeconds, 1_800);
  assert.equal(loaded.hageziRotationMode, "client");
  assert.deepEqual(loaded.hageziUpstreamEndpoints, []);
  assert.ok(Object.isFrozen(loaded));
});

test("TRUST_PROXY_HEADERS: unset/empty/truthy enable trust, anything else disables it", () => {
  for (const value of [undefined, "", "1", "true", "TRUE", " yes ", "on"]) assert.equal(config.parseTrust(value), true, JSON.stringify(value));
  for (const value of ["0", "false", "off", "no", "2", "enabled"]) assert.equal(config.parseTrust(value), false, JSON.stringify(value));
});

test("platform defaults pick the header the platform edge sets itself", () => {
  assert.deepEqual(config.loadConfig({ DOH_BUILD_PLATFORM: "vercel" }).clientIpHeaders, ["x-real-ip", "x-forwarded-for"]);
  assert.deepEqual(config.loadConfig({ DOH_BUILD_PLATFORM: "netlify" }).clientIpHeaders, ["x-nf-client-connection-ip"]);
  // DOH_BUILD_PLATFORM is always inlined by next.config.ts; the runtime
  // VERCEL/NETLIFY markers are not consulted.
  assert.equal(config.loadConfig({ VERCEL: "1" }).platform, "self-hosted");
  assert.deepEqual(
    config.loadConfig({ DOH_BUILD_PLATFORM: "netlify", CLIENT_IP_HEADERS: " CF-Connecting-IP , x-real-ip " }).clientIpHeaders,
    ["cf-connecting-ip", "x-real-ip"],
    "CLIENT_IP_HEADERS overrides the platform default",
  );
});

test("CLIENT_IP_HEADERS drops invalid names, de-duplicates entries, and falls back when none are valid", () => {
  assert.deepEqual(
    config.loadConfig({ CLIENT_IP_HEADERS: " CF-Connecting-IP, x-real-ip, cf-connecting-ip, bad header, x-forwarded-for\tbad" }).clientIpHeaders,
    ["cf-connecting-ip", "x-real-ip"],
    "header names are normalized, valid tokens only, and retain first-seen order",
  );
  assert.deepEqual(
    config.loadConfig({ DOH_BUILD_PLATFORM: "vercel", CLIENT_IP_HEADERS: "bad header, invalid:name" }).clientIpHeaders,
    ["x-real-ip", "x-forwarded-for"],
    "an override with no valid field names uses the safe platform default",
  );
});

test("loadConfig platform detection uses only the supplied environment", () => {
  const previous = process.env.DOH_BUILD_PLATFORM;
  try {
    process.env.DOH_BUILD_PLATFORM = "vercel";
    assert.equal(config.loadConfig().platform, "vercel", "the default config retains the process/build platform");
    assert.equal(config.loadConfig({}).platform, "self-hosted", "an explicit empty environment stays isolated");
    assert.equal(config.loadConfig({ DOH_BUILD_PLATFORM: "netlify" }).platform, "netlify");
  } finally {
    if (previous === undefined) delete process.env.DOH_BUILD_PLATFORM;
    else process.env.DOH_BUILD_PLATFORM = previous;
  }
});

test("numeric settings are validated and clamped", () => {
  const load = (env) => config.loadConfig(env);
  assert.equal(load({ RATE_LIMIT_PER_MINUTE: "250" }).rateLimitPerMinute, 250);
  for (const bad of ["0", "-5", "1.5", "0x10", "1e2", "+100", "abc", " "]) assert.equal(load({ RATE_LIMIT_PER_MINUTE: bad }).rateLimitPerMinute, 100, bad);
  assert.equal(load({ TRUSTED_PROXY_HOPS: "2" }).trustedProxyHops, 2);
  assert.equal(load({ TRUSTED_PROXY_HOPS: "999" }).trustedProxyHops, 16);
  assert.equal(load({ TRUSTED_PROXY_HOPS: "x" }).trustedProxyHops, 1);
  assert.equal(load({ TRUSTED_PROXY_HOPS: "0x8" }).trustedProxyHops, 1);
  assert.equal(load({ TRUSTED_PROXY_HOPS: "1e1" }).trustedProxyHops, 1);
  assert.equal(load({ HAGEZI_ROTATION_SECONDS: "1" }).hageziRotationSeconds, 60);
  assert.equal(load({ HAGEZI_ROTATION_SECONDS: "999999" }).hageziRotationSeconds, 86_400);
  assert.equal(load({ HAGEZI_ROTATION_SECONDS: "abc" }).hageziRotationSeconds, 1_800);
  assert.equal(load({ HAGEZI_ROTATION_SECONDS: "0x3c" }).hageziRotationSeconds, 1_800);
  assert.equal(load({ HAGEZI_ROTATION_SECONDS: "1e2" }).hageziRotationSeconds, 1_800);
  assert.equal(load({ HAGEZI_ROTATION_SECONDS: "" }).hageziRotationSeconds, 1_800);
  assert.equal(load({ HAGEZI_ROTATION_MODE: " Request " }).hageziRotationMode, "request");
  assert.equal(load({ HAGEZI_ROTATION_MODE: "TIME" }).hageziRotationMode, "time");
  assert.equal(load({ HAGEZI_ROTATION_MODE: "bogus" }).hageziRotationMode, "client");
  assert.deepEqual(load({ TRUSTED_PROXIES: " 10.1.0.0/16 , LOOPBACK " }).trustedProxies, ["10.1.0.0/16", "loopback"]);
  assert.deepEqual(load({ TRUSTED_PROXIES: " " }).trustedProxies, ["loopback", "private"]);
});

test("decimal-digit values of any length are clamped to their bounds, not discarded", () => {
  // Longer than a finite Number: parses to Infinity and must still clamp.
  const huge = "9".repeat(400);
  assert.equal(config.loadConfig({ RATE_LIMIT_PER_MINUTE: huge }).rateLimitPerMinute, Number.MAX_SAFE_INTEGER);
  assert.equal(config.loadConfig({ TRUSTED_PROXY_HOPS: huge }).trustedProxyHops, 16);
  assert.equal(config.loadConfig({ HAGEZI_ROTATION_SECONDS: huge }).hageziRotationSeconds, 86_400);
  assert.equal(config.loadConfig({ HAGEZI_ROTATION_SECONDS: `0${huge}` }).hageziRotationSeconds, 86_400, "leading zeros do not change the value");
  // Zero stays invalid however many digits it is written with.
  assert.equal(config.loadConfig({ RATE_LIMIT_PER_MINUTE: "0".repeat(400) }).rateLimitPerMinute, 100);
});

test("HAGEZI_UPSTREAM_ENDPOINTS keeps only valid http(s) entries", () => {
  const loaded = config.loadConfig({
    HAGEZI_UPSTREAM_ENDPOINTS: " https://one.test/dns-query , not a url,, ftp://three.test/dns-query, http://two.test:8443/q ",
  });
  assert.deepEqual(loaded.hageziUpstreamEndpoints, ["https://one.test/dns-query", "http://two.test:8443/q"]);
});

test("the socket-IP preload uses the header and flag names config.ts expects", async () => {
  const preload = await readFile(new URL("../server/socket-ip-preload.cjs", import.meta.url), "utf8");
  assert.match(preload, new RegExp(`const HEADER = "${config.SOCKET_IP_HEADER}";`));
  assert.match(preload, new RegExp(`const FLAG = "${config.SOCKET_IP_PRELOAD_FLAG}";`));
});

test("getClientIp: trusted header first, the X-Forwarded-For entry TRUSTED_PROXY_HOPS from the right", () => {
  const get = (headers, identity = DEFAULT_IDENTITY) => clientIp.getClientIp(new Headers(headers), identity);
  assert.equal(get({ "x-forwarded-for": "6.6.6.6, 2.2.2.2" }), "2.2.2.2");
  assert.equal(get({ "x-forwarded-for": "9.9.9.9, 2.2.2.2, 10.0.0.5" }, { ...DEFAULT_IDENTITY, trustedProxyHops: 2 }), "2.2.2.2");
  assert.equal(get({ "x-forwarded-for": "2.2.2.2" }, { ...DEFAULT_IDENTITY, trustedProxyHops: 2 }), undefined, "too few hops: no identity");
  assert.equal(get({ "x-forwarded-for": "2.2.2.2, junk" }), undefined, "an unusable entry never falls back to a client-written one");
  assert.equal(get({ "x-real-ip": "7.7.7.7", "x-forwarded-for": "2.2.2.2" }), "2.2.2.2", "X-Real-IP is ignored unless configured");
  const realIpFirst = { ...DEFAULT_IDENTITY, clientIpHeaders: ["x-real-ip", "x-forwarded-for"] };
  assert.equal(get({ "x-real-ip": "7.7.7.7", "x-forwarded-for": "2.2.2.2" }, realIpFirst), "7.7.7.7");
  assert.equal(get({ "x-real-ip": "bogus", "x-forwarded-for": "2.2.2.2" }, realIpFirst), "2.2.2.2", "a bad trusted header falls back to the next one");
});

test("getClientIp: empty X-Forwarded-For entries preserve trusted-hop positions and fail closed", () => {
  const get = (headers, identity = DEFAULT_IDENTITY) => clientIp.getClientIp(new Headers(headers), identity);
  assert.equal(get({ "x-forwarded-for": "2.2.2.2, " }), undefined, "a missing nearest-proxy entry is not skipped");
  assert.equal(
    get(
      { "x-forwarded-for": "9.9.9.9, , 10.0.0.5" },
      { ...DEFAULT_IDENTITY, trustedProxyHops: 2 },
    ),
    undefined,
    "an empty intermediate hop cannot shift selection to an earlier client-supplied entry",
  );
  assert.equal(
    get(
      { "x-forwarded-for": "9.9.9.9, 2.2.2.2, 10.0.0.5" },
      { ...DEFAULT_IDENTITY, trustedProxyHops: 2 },
    ),
    "2.2.2.2",
    "a well-formed chain still selects the configured hop",
  );
});

test("getClientIp: the socket address is used when trust is off, and as the trusted-mode fallback, only with the preload", () => {
  const headers = new Headers({ "x-forwarded-for": "2.2.2.2", "x-doh-socket-ip": "::ffff:10.0.0.5" });
  const off = { ...DEFAULT_IDENTITY, trustProxyHeaders: false };
  assert.equal(clientIp.getClientIp(headers, off), undefined, "no preload: the socket header is ignored");
  assert.equal(clientIp.getClientIp(headers, DEFAULT_IDENTITY), "2.2.2.2", "no preload (managed platform): the header is trusted");
  globalThis.__dohSocketIpPreload = true;
  try {
    assert.equal(clientIp.getClientIp(headers, off), "10.0.0.5");
    assert.equal(clientIp.getClientIp(headers, DEFAULT_IDENTITY), "2.2.2.2", "private peer = trusted proxy");
    assert.equal(clientIp.getClientIp(new Headers({ "x-doh-socket-ip": "10.0.0.6" }), DEFAULT_IDENTITY), "10.0.0.6");
  } finally {
    delete globalThis.__dohSocketIpPreload;
  }
});

test("getClientIp: disabled forwarding trust takes a socket-only path", () => {
  globalThis.__dohSocketIpPreload = true;
  try {
    const trustOff = { ...DEFAULT_IDENTITY, trustProxyHeaders: false };
    Object.defineProperties(trustOff, {
      trustedProxies: { get() { throw new Error("trusted-proxy matcher must not be read when forwarding trust is disabled"); } },
      clientIpHeaders: { get() { throw new Error("forwarding headers must not be selected when forwarding trust is disabled"); } },
    });
    const socketOnlyHeaders = {
      get(name) {
        assert.equal(name, config.SOCKET_IP_HEADER, "only the preload-supplied socket peer may be read");
        return "::ffff:10.0.0.5";
      },
    };
    assert.equal(clientIp.getClientIp(socketOnlyHeaders, trustOff), "10.0.0.5");
  } finally {
    delete globalThis.__dohSocketIpPreload;
  }
});

test("without a known socket address, self-hosted builds ignore forwarding headers (they could be forged)", () => {
  const headers = () => new Headers({ "x-forwarded-for": "6.6.6.6, 2.2.2.2" });
  const selfHosted = { ...DEFAULT_IDENTITY, platform: "self-hosted" };
  // No preload (no socket header): the header cannot be attributed to a trusted peer.
  assert.equal(clientIp.getClientIp(headers(), selfHosted), undefined, "self-hosted without preload: no identity from the header");
  // Rotating the header must not mint identities.
  const minted = new Set(["1.1.1.1", "2.2.2.2", "3.3.3.3"].map((ip) =>
    clientIp.getClientIp(new Headers({ "x-forwarded-for": ip }), selfHosted)));
  assert.deepEqual([...minted], [undefined]);
  // Managed platforms set the header themselves, so they keep trusting it.
  for (const platform of ["vercel", "netlify"]) {
    assert.equal(clientIp.getClientIp(headers(), { ...DEFAULT_IDENTITY, platform }), "2.2.2.2", platform);
  }
  // Trust disabled stays unaffected: no identity without a socket address.
  assert.equal(clientIp.getClientIp(headers(), { ...selfHosted, trustProxyHeaders: false }), undefined);
});

test("self-hosted with the preload: a header-less socket address is never a trusted proxy", () => {
  globalThis.__dohSocketIpPreload = true;
  try {
    const selfHosted = { ...DEFAULT_IDENTITY, platform: "self-hosted" };
    // Preload loaded but Node reported no remote address (for example a Unix
    // socket): the header is still unattributable, so it is ignored.
    assert.equal(clientIp.getClientIp(new Headers({ "x-forwarded-for": "2.2.2.2" }), selfHosted), undefined);
    // A known loopback peer is still a trusted proxy, so its header is honored.
    assert.equal(
      clientIp.getClientIp(new Headers({ "x-forwarded-for": "2.2.2.2", "x-doh-socket-ip": "127.0.0.1" }), selfHosted),
      "2.2.2.2",
    );
  } finally {
    delete globalThis.__dohSocketIpPreload;
  }
});

test("TRUSTED_PROXIES: forwarding headers from a peer outside the list are ignored", () => {
  globalThis.__dohSocketIpPreload = true;
  try {
    const get = (peer, trustedProxies = DEFAULT_IDENTITY.trustedProxies, xff = "6.6.6.6") =>
      clientIp.getClientIp(new Headers({ "x-forwarded-for": xff, "x-doh-socket-ip": peer }), { ...DEFAULT_IDENTITY, trustedProxies });
    // A directly connected internet client cannot mint identities.
    assert.equal(get("203.0.113.9"), "203.0.113.9");
    assert.equal(get("::ffff:203.0.113.9"), "203.0.113.9");
    assert.equal(get("2001:db8:1:2::7"), "2001:db8:1:2::/64");
    // Default ranges: loopback and private (RFC 1918 / RFC 4193).
    for (const peer of ["127.0.0.1", "::1", "::ffff:127.0.0.1", "10.1.2.3", "172.17.0.1", "192.168.1.1", "fd00::1"]) {
      assert.equal(get(peer), "6.6.6.6", peer);
    }
    assert.equal(get("172.32.0.1"), "172.32.0.1", "outside 172.16.0.0/12");
    assert.equal(get("169.254.1.1"), "169.254.1.1", "link-local is opt-in");
    assert.equal(get("169.254.1.1", ["linklocal"]), "6.6.6.6");
    // Explicit IPs/CIDRs, `*` and `none`.
    assert.equal(get("203.0.113.9", ["203.0.113.0/24"]), "6.6.6.6");
    assert.equal(get("203.0.113.9", ["203.0.113.9"]), "6.6.6.6");
    assert.equal(get("2001:db8::5", ["2001:db8::/32"]), "6.6.6.6");
    assert.equal(get("203.0.113.9", ["*"]), "6.6.6.6", "* trusts every peer (pre-2.10 behavior)");
    assert.equal(get("127.0.0.1", ["none"]), "127.0.0.1");
    assert.equal(get("127.0.0.1", ["not-an-ip", "10.0.0.0/99"]), "127.0.0.1", "invalid entries are ignored");
    assert.equal(get("10.1.2.3", ["10.0.0.0/0x8"]), "10.1.2.3", "CIDR prefixes must be decimal digits");
    assert.equal(get("10.1.2.3", ["10.0.0.0/1e1"]), "10.1.2.3", "CIDR prefixes are not JS numbers");
    assert.equal(
      get("203.0.113.9", ["203.0.113.9:443", "[203.0.113.9]", "203.0.113.9%eth0", "fe80::1%eth0/128"]),
      "203.0.113.9",
      "trusted-proxy entries must be bare IP/CIDR literals",
    );
  } finally {
    delete globalThis.__dohSocketIpPreload;
  }
});

test("TRUSTED_PROXIES: Object.prototype names are unknown entries, not named ranges", () => {
  globalThis.__dohSocketIpPreload = true;
  try {
    const get = (trustedProxies) =>
      clientIp.getClientIp(new Headers({ "x-forwarded-for": "6.6.6.6", "x-doh-socket-ip": "127.0.0.1" }), {
        ...DEFAULT_IDENTITY,
        trustedProxies,
      });
    // Before the fix these threw "named is not iterable" on every request.
    assert.equal(get(["constructor", "__proto__", "toString", "hasOwnProperty"]), "127.0.0.1", "ignored, not trusted");
    assert.equal(get(["constructor", "loopback"]), "6.6.6.6", "real named ranges still work next to unknown names");
  } finally {
    delete globalThis.__dohSocketIpPreload;
  }
});

test("normalizeIp validates address decorations, collapses IPv4-mapped IPv6 and keys IPv6 by /64", () => {
  const cases = new Map([
    ["1.2.3.4", "1.2.3.4"],
    ["1.2.3.4:8080", "1.2.3.4"],
    ["::ffff:1.2.3.4", "1.2.3.4"],
    ["[::ffff:1.2.3.4]:99", "1.2.3.4"],
    ["[2001:db8::1]:443", "2001:db8:0:0::/64"],
    ["2001:db8:1:2:3:4:5:6", "2001:db8:1:2::/64"],
    ["2001:db8::", "2001:db8:0:0::/64"],
    ["::1", "0:0:0:0::/64"],
    ["fe80::1%eth0", "fe80:0:0:0::/64"],
    ["[fe80::1%eth0]:443", "fe80:0:0:0::/64"],
    ["64:ff9b::192.0.2.1", "64:ff9b:0:0::/64"],
    ["::", "0:0:0:0::/64"],
    ["[2001:db8::1]junk", undefined],
    ["[2001:db8::1]:443junk", undefined],
    ["[2001:db8::1]:70000", undefined],
    ["1.2.3.4:70000", undefined],
    ["1.2.3.4%eth0", undefined],
    ["2001:db8::1%", undefined],
    ["2001:db8::1%eth0%extra", undefined],
    ["2001:db8::1%eth0/64", undefined],
    ["2001:db8::1%eth 0", undefined],
    [`2001:db8::1${"x".repeat(129)}`, undefined],
    // Brackets delimit IPv6 literals only; a bracketed IPv4 address is malformed.
    ["[1.2.3.4]", undefined],
    ["[1.2.3.4]:80", undefined],
    ["[::ffff:1.2.3.4]", "1.2.3.4"],
    ["garbage", undefined],
    ["999.1.1.1", undefined],
    ["::::", undefined],
    ["   ", undefined],
  ]);
  for (const [raw, expected] of cases) assert.equal(clientIp.normalizeIp(raw), expected, JSON.stringify(raw));
});

test("NEXT_PUBLIC_SITE_URL: scheme is case-insensitive, a bare host gets https, other schemes are ignored", async () => {
  const keys = ["NEXT_PUBLIC_SITE_URL", "CONTEXT", "URL", "DEPLOY_PRIME_URL", "VERCEL_ENV", "VERCEL_URL", "VERCEL_PROJECT_PRODUCTION_URL"];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const siteUrl = async (value) => {
    for (const key of keys) delete process.env[key];
    if (value !== undefined) process.env.NEXT_PUBLIC_SITE_URL = value;
    return (await importSource("lib/site.ts", { fresh: true })).SITE_URL;
  };
  try {
    assert.equal(await siteUrl("https://dns.example.com/some/path?x=1"), "https://dns.example.com", "path and query are dropped");
    assert.equal(await siteUrl("HTTPS://DNS.Example.com"), "https://dns.example.com", "mixed-case scheme (was mangled into https://https)");
    assert.equal(await siteUrl("Http://localhost:8367"), "http://localhost:8367");
    assert.equal(await siteUrl("dns.example.com"), "https://dns.example.com", "bare host");
    assert.equal(await siteUrl("localhost:3000"), "https://localhost:3000", "host:port is not mistaken for a scheme");
    assert.equal(await siteUrl("ftp://dns.example.com"), "http://localhost:3000", "non-http(s) scheme is ignored, not rewritten");
    assert.equal(await siteUrl("   "), "http://localhost:3000", "blank value falls through to the default");
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

test("HAGEZI_UPSTREAM_ENDPOINTS: a bare trailing '?' does not double the GET separator", async () => {
  process.env.HAGEZI_UPSTREAM_ENDPOINTS = "https://bare-query.test/dns-query?";
  try {
    const [upstream] = (await importDoh({ fresh: true })).getHageziUpstreams();
    assert.equal(upstream.href, "https://bare-query.test/dns-query", "POST target has no dangling '?'");
    assert.equal(upstream.getPrefix, "https://bare-query.test/dns-query?", "GET adds exactly one separator");
  } finally {
    delete process.env.HAGEZI_UPSTREAM_ENDPOINTS;
  }
});

test("doh.ts applies HAGEZI_UPSTREAM_ENDPOINTS without rotation", async () => {
  process.env.HAGEZI_UPSTREAM_ENDPOINTS = "https://one.test/dns-query?token=a, http://two.test:8443/q";
  process.env.HAGEZI_ROTATION_MODE = "request";
  try {
    const doh = await importDoh({ fresh: true });
    for (let i = 0; i < 4; i += 1) {
      assert.deepEqual(doh.getHageziUpstreams().map((upstream) => upstream.endpoint), ["https://one.test/dns-query?token=a", "http://two.test:8443/q"]);
    }
    assert.equal(doh.getHageziUpstreams()[0].getPrefix, "https://one.test/dns-query?token=a&");
  } finally {
    delete process.env.HAGEZI_UPSTREAM_ENDPOINTS;
    delete process.env.HAGEZI_ROTATION_MODE;
  }
});

test("doh.ts HAGEZI_ROTATION_MODE=request round-robins the primary resolver per request", async () => {
  process.env.HAGEZI_ROTATION_MODE = "request";
  try {
    const doh = await importDoh({ fresh: true });
    const firsts = Array.from({ length: 4 }, () => doh.getHageziUpstreams()[0].endpoint);
    assert.equal(new Set(firsts.slice(0, 3)).size, 3, "three consecutive requests start on three different resolvers");
    assert.equal(firsts[3], firsts[0], "the cycle repeats after one full round");
    assert.equal(new Set(doh.getHageziUpstreams().map((upstream) => upstream.endpoint)).size, 3);
  } finally {
    delete process.env.HAGEZI_ROTATION_MODE;
  }
});

test("doh.ts default client rotation: stable per client key, spread across resolvers", async () => {
  delete process.env.HAGEZI_ROTATION_MODE;
  const doh = await importDoh({ fresh: true });
  const first = (key) => doh.getHageziUpstreams(key)[0].endpoint;
  for (const key of ["203.0.113.1", "2001:db8:1:2::/64"]) assert.equal(first(key), first(key), "stable for one client");
  const firsts = new Set(Array.from({ length: 64 }, (_, i) => first(`198.51.100.${i}`)));
  assert.equal(firsts.size, 3, "different clients start on every resolver");
  const keyless = new Set(Array.from({ length: 3 }, () => first(null)));
  assert.equal(keyless.size, 3, "requests without a client key round-robin");
});

test("doh.ts HAGEZI_ROTATION_SECONDS sets the time slot", async () => {
  process.env.HAGEZI_ROTATION_SECONDS = "60";
  process.env.HAGEZI_ROTATION_MODE = "time";
  const realNow = Date.now;
  try {
    const doh = await importDoh({ fresh: true });
    const firstAt = (now) => {
      Date.now = () => now;
      return doh.getHageziUpstreams()[0].endpoint;
    };
    const slot = 60_000 * 300;
    assert.equal(firstAt(slot), firstAt(slot + 59_000));
    assert.notEqual(firstAt(slot), firstAt(slot + 60_000));
  } finally {
    Date.now = realNow;
    delete process.env.HAGEZI_ROTATION_SECONDS;
    delete process.env.HAGEZI_ROTATION_MODE;
  }
});

test("requests without a client key only count against the global in-flight ceiling", async () => {
  const doh = await importDoh();
  const originalFetch = globalThis.fetch;
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    await gate;
    return dnsAnswer();
  };
  try {
    const options = { upstreams: [{ endpoint: "https://no-key.test/dns-query" }], timeoutMs: 2_000, failover: false };
    const count = doh.MAX_IN_FLIGHT_PER_IP + 1;
    const held = Array.from({ length: count }, () => doh.proxyRequest(getRequest(), options));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(calls, count);
    release();
    assert.ok((await Promise.all(held)).every((response) => response.status === 200));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("next.config.ts caps the buffered request body one byte above MAX_DNS_MESSAGE_SIZE", async () => {
  const dns = await importSource("lib/dns.ts");
  const nextConfig = await readFile(new URL("../next.config.ts", import.meta.url), "utf8");
  const cap = Number(/proxyClientMaxBodySize: ([\d_]+)/.exec(nextConfig)?.[1].replaceAll("_", ""));
  assert.equal(cap, dns.MAX_DNS_MESSAGE_SIZE + 1);
  const preload = await readFile(new URL("../server/socket-ip-preload.cjs", import.meta.url), "utf8");
  const split = Number(/const BODY_CAP_BYTES = ([\d_]+)/.exec(preload)?.[1].replaceAll("_", ""));
  assert.equal(split, cap, "the preload splits body chunks at the same cap");
});

test("the preload preserves createServer overloads and event signatures while tightening timeouts", () => {
  // fileURLToPath, not URL#pathname: the latter keeps percent-encoding (spaces) and breaks on Windows.
  const preload = fileURLToPath(new URL("../server/socket-ip-preload.cjs", import.meta.url));
  const script = `
    const http = require("node:http");
    const a = http.createServer(() => {});
    const b = http.createServer({ requestTimeout: 1234 }, () => {});
    const c = http.createServer(
      { requestTimeout: undefined, headersTimeout: undefined, connectionsCheckingInterval: undefined },
      () => {},
    );
    const shortRequest = http.createServer({ requestTimeout: 100 }, () => {});
    const shortHeaders = http.createServer({ headersTimeout: 200 }, () => {});
    const explicitInterval = http.createServer(
      { requestTimeout: 100, connectionsCheckingInterval: 2000 },
      () => {},
    );
    const nullOptions = http.createServer(null, () => {});
    let nullRejected = null;
    try {
      http.createServer({ requestTimeout: null }, () => {});
    } catch (error) {
      nullRejected = error.code;
    }
    const invalidOptions = [false, true, 0, 1, "abc", []].map((options) => {
      try {
        http.createServer(options, () => {});
        return "accepted";
      } catch (error) {
        return error.code;
      }
    });
    let conflictingTimeouts = null;
    try {
      http.createServer({ requestTimeout: 1234, headersTimeout: 2000 }, () => {});
    } catch (error) {
      conflictingTimeouts = error.code;
    }
    const report = {
      a: [a.requestTimeout, a.headersTimeout],
      b: [b.requestTimeout, b.headersTimeout],
      c: [c.requestTimeout, c.headersTimeout, c.connectionsCheckingInterval],
      shortRequest: [shortRequest.requestTimeout, shortRequest.headersTimeout, shortRequest.connectionsCheckingInterval],
      shortHeaders: [shortHeaders.requestTimeout, shortHeaders.headersTimeout, shortHeaders.connectionsCheckingInterval],
      explicitInterval: [explicitInterval.requestTimeout, explicitInterval.connectionsCheckingInterval],
      nullOptions: [nullOptions.requestTimeout, nullOptions.headersTimeout, nullOptions.listenerCount("request")],
      nullRejected,
      invalidOptions,
      conflictingTimeouts,
      preload: globalThis.__dohSocketIpPreload,
      listeningArgs: null,
      closeArgs: null,
      body: null,
    };
    const server = http.createServer(undefined, (_req, res) => res.end("ok"));
    server.on("listening", (...args) => { report.listeningArgs = args.length; });
    server.on("close", (...args) => {
      report.closeArgs = args.length;
      process.stdout.write(JSON.stringify(report));
    });
    server.listen(0, "127.0.0.1", () => {
      http.get({ host: "127.0.0.1", port: server.address().port }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => { report.body = body; server.close(); });
      }).on("error", (error) => {
        console.error(error);
        process.exitCode = 1;
        server.close();
      });
    });
  `;
  const output = execFileSync(process.execPath, ["--require", preload, "-e", script], { encoding: "utf8", timeout: 5_000 });
  assert.deepEqual(JSON.parse(output), {
    a: [10_000, 5_000],
    b: [1234, 1234],
    c: [10_000, 5_000, 1_000],
    shortRequest: [100, 100, 100],
    shortHeaders: [10_000, 200, 200],
    explicitInterval: [100, 2_000],
    nullOptions: [10_000, 5_000, 1],
    nullRejected: "ERR_INVALID_ARG_TYPE",
    invalidOptions: Array(6).fill("ERR_INVALID_ARG_TYPE"),
    conflictingTimeouts: "ERR_OUT_OF_RANGE",
    preload: true,
    listeningArgs: 0,
    closeArgs: 0,
    body: "ok",
  }, "default timeouts and the default check interval respect short deadlines while explicit intervals and Node's native validation are preserved");
});

test("X-Forwarded-For hop selection walks from the right and keeps empty fields as positions", () => {
  // No socket address here, so an empty or missing selected field must yield no identity.
  const get = (xff, hops) => clientIp.getClientIp(new Headers({ "x-forwarded-for": xff }), { ...DEFAULT_IDENTITY, trustedProxyHops: hops });
  assert.equal(get(",", 1), undefined, "a lone comma selects an empty last field");
  assert.equal(get(",", 2), undefined, "a leading empty field is still a position");
  assert.equal(get("1.1.1.1, , 2.2.2.2", 2), undefined, "an empty entry at the selected hop fails closed");
  assert.equal(get("9.9.9.9,2.2.2.2", 2), "9.9.9.9", "the first hop from the right with two entries");
  assert.equal(get("9.9.9.9,2.2.2.2", 3), undefined, "more hops than entries selects nothing");
  assert.equal(get(" 9.9.9.9 , 2.2.2.2 ", 2), "9.9.9.9", "fields are trimmed");
});
