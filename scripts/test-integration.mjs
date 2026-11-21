/**
 * End-to-end integration tests. Launches the PRODUCTION build with
 * `next start` (plus server/socket-ip-preload.cjs, exactly like `npm start`)
 * against a local mock DoH upstream and exercises real HTTP: GET/POST,
 * invalid content types, oversized bodies, slow clients, upstream failures,
 * response headers, routing, the per-client rate limit in both
 * TRUST_PROXY_HEADERS modes, the TRUSTED_PROXIES peer check, the buffered
 * body cap and the transport-level request timeout. (Processes are only terminated in teardown;
 * graceful shutdown itself is not asserted.)
 *
 * Requires `npm run build` first (CI runs build before this script).
 * Hermetic via HAGEZI_UPSTREAM_ENDPOINTS (see src/lib/config.ts).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import http from "node:http";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { DNS_MESSAGE, validQuery } from "./lib/dns-fixtures.mjs";
import { startMockUpstream } from "./lib/mock-upstream.mjs";

function freePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** Raw GET via node:http so the source address and headers are fully controlled. */
function rawGet(base, path, { headers = {}, localAddress } = {}) {
  const { port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, headers, localAddress, agent: false }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end();
  });
}

// Runtime settings that every app instance must set explicitly. A value left in
// the developer's shell (for example TRUSTED_PROXIES=none) would otherwise change
// what these tests measure, so it is removed from the inherited environment.
const INHERITED_RUNTIME_SETTINGS = [
  "CLIENT_IP_HEADERS",
  "HAGEZI_ROTATION_MODE",
  "HAGEZI_ROTATION_SECONDS",
  "HAGEZI_UPSTREAM_ENDPOINTS",
  "RATE_LIMIT_PER_MINUTE",
  "TRUST_PROXY_HEADERS",
  "TRUSTED_PROXIES",
  "TRUSTED_PROXY_HOPS",
];

function hermeticEnvironment() {
  const env = { ...process.env };
  for (const name of INHERITED_RUNTIME_SETTINGS) delete env[name];
  return env;
}

async function startApp(env) {
  const port = await freePort();
  const child = spawn(
    process.execPath,
    ["--require", "./server/socket-ip-preload.cjs", "node_modules/next/dist/bin/next", "start", "-p", String(port)],
    {
      env: { ...hermeticEnvironment(), HOSTNAME: "127.0.0.1", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let logs = "";
  let spawnError;
  child.stdout.on("data", (d) => (logs += d));
  child.stderr.on("data", (d) => (logs += d));
  child.once("error", (error) => {
    spawnError = error;
  });

  const deadline = performance.now() + 90_000;
  const exitDescription = () => child.signalCode ?? child.exitCode;
  let lastError;
  while (performance.now() < deadline) {
    if (spawnError) throw new Error(`next start could not be spawned\n${logs}`, { cause: spawnError });
    if (exitDescription() !== null) throw new Error(`next start exited early (${exitDescription()})\n${logs}`);
    const remainingMs = deadline - performance.now();
    if (remainingMs < 1) break;
    try {
      // Bound each readiness request by the remaining whole-millisecond startup
      // budget. Recheck the child and deadline after reading the response too.
      const signal = AbortSignal.timeout(Math.min(1_000, Math.floor(remainingMs)));
      const res = await fetch(`http://127.0.0.1:${port}/`, { signal });
      await res.arrayBuffer();
      if (spawnError) throw new Error(`next start could not be spawned\n${logs}`, { cause: spawnError });
      if (exitDescription() !== null) throw new Error(`next start exited early (${exitDescription()})\n${logs}`);
      if (performance.now() >= deadline) break;
      if (res.ok) return { child, base: `http://127.0.0.1:${port}` };
    } catch (error) {
      lastError = error;
    }
    const pauseMs = deadline - performance.now();
    if (pauseMs > 0) await delay(Math.min(200, Math.ceil(pauseMs)));
  }
  if (spawnError) throw new Error(`next start could not be spawned\n${logs}`, { cause: spawnError });
  child.kill("SIGKILL");
  throw new Error(`app did not become ready: ${lastError}\n${logs}`);
}

async function stopApp(app) {
  // An exit that already happened never emits again, so waiting for it would
  // only burn the full timeout.
  if (!app || app.child.exitCode !== null || app.child.signalCode !== null) return;
  app.child.kill("SIGTERM");
  let timeout;
  const exited = await Promise.race([
    new Promise((resolve) => app.child.once("exit", () => resolve(true))),
    new Promise((resolve) => {
      timeout = setTimeout(() => resolve(false), 10_000);
    }),
  ]);
  // Cancel the losing timer when the child exits, so teardown does not keep
  // the test process alive for another 10 seconds.
  clearTimeout(timeout);
  if (!exited) app.child.kill("SIGKILL");
}

const VALID_QUERY = Buffer.from(validQuery());
const VALID_QUERY_B64 = VALID_QUERY.toString("base64url");

const LIMIT = 3;
const DOH_PATH = `/api/doh/dns-query?dns=${VALID_QUERY_B64}`;

let mock;
let app;
let failingApp;
let trustedApp;
let untrustedApp;
let noProxyApp;

before(async () => {
  assert.ok(existsSync(".next/BUILD_ID"), "run `npm run build` before the integration tests");
  mock = await startMockUpstream();
  const upstream = { HAGEZI_UPSTREAM_ENDPOINTS: `http://127.0.0.1:${mock.address().port}/dns-query` };
  // Upstream that refuses connections, to exercise the failure path.
  const deadPort = await freePort();
  const starts = await Promise.allSettled([
    startApp(upstream),
    startApp({ HAGEZI_UPSTREAM_ENDPOINTS: `http://127.0.0.1:${deadPort}/dns-query` }),
    startApp({ ...upstream, TRUST_PROXY_HEADERS: "1", RATE_LIMIT_PER_MINUTE: String(LIMIT) }),
    startApp({ ...upstream, TRUST_PROXY_HEADERS: "0", RATE_LIMIT_PER_MINUTE: String(LIMIT) }),
    // Default trust, but no peer is a trusted proxy: models a directly
    // exposed instance (the test client connects from loopback).
    startApp({ ...upstream, TRUSTED_PROXIES: "none", RATE_LIMIT_PER_MINUTE: String(LIMIT) }),
  ]);
  const failure = starts.find((result) => result.status === "rejected");
  if (failure) {
    // Stop the servers that did start; otherwise they outlive the failed run.
    await Promise.all(starts.filter((result) => result.status === "fulfilled").map((result) => stopApp(result.value)));
    throw failure.reason;
  }
  [app, failingApp, trustedApp, untrustedApp, noProxyApp] = starts.map((result) => result.value);
});

after(async () => {
  await Promise.all([stopApp(noProxyApp), stopApp(untrustedApp), stopApp(trustedApp), stopApp(failingApp), stopApp(app)]);
  // Guarded: when setup fails before the mock exists (e.g. missing BUILD_ID),
  // an unconditional mock?.close(resolve) would never settle and hang teardown.
  if (mock) await new Promise((resolve) => mock.close(resolve));
});

test("GET with a valid dns parameter proxies a matching response", async () => {
  const res = await fetch(`${app.base}/api/doh/dns-query?dns=${VALID_QUERY_B64}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), DNS_MESSAGE);
  assert.match(res.headers.get("cache-control") ?? "", /max-age=120/); // upstream max-age relayed for GET
  const body = new Uint8Array(await res.arrayBuffer());
  // No Content-Length: Next.js drops the one a route sets, so the answer is chunked.
  assert.equal(res.headers.get("content-length"), null);
  assert.equal(body.length > 12, true);
  assert.equal((body[0] << 8) | body[1], 0x1234); // transaction ID preserved
  assert.equal(body[2] & 0x80, 0x80); // QR bit set
});

test("GET with a malformed or missing dns parameter is rejected", async () => {
  const bad = await fetch(`${app.base}/api/doh/dns-query?dns=not!base64!`);
  assert.equal(bad.status, 400);
  const missing = await fetch(`${app.base}/api/doh/dns-query`);
  assert.equal(missing.status, 400);
});

test("POST with a valid body proxies a matching response", async () => {
  const res = await fetch(`${app.base}/api/doh/dns-query`, {
    method: "POST",
    headers: { "content-type": DNS_MESSAGE },
    body: VALID_QUERY,
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), DNS_MESSAGE);
  const body = new Uint8Array(await res.arrayBuffer());
  assert.equal((body[0] << 8) | body[1], 0x1234);
});

test("POST with a wrong content type gets 415", async () => {
  const res = await fetch(`${app.base}/api/doh/dns-query`, {
    method: "POST",
    headers: { "content-type": "text/plain" },
    body: "hello",
  });
  assert.equal(res.status, 415);
});

test("POST body exceeding the size cap mid-stream gets 413", async () => {
  // Stream more than MAX_DNS_MESSAGE_SIZE with chunked encoding so the
  // server's own size cap (not a client-side content-length mismatch)
  // terminates the request partway through the upload.
  const res = await fetch(`${app.base}/api/doh/dns-query`, {
    method: "POST",
    headers: { "content-type": DNS_MESSAGE },
    duplex: "half",
    body: (async function* () {
      const chunk = Buffer.alloc(1024);
      for (let i = 0; i < 5; i += 1) yield chunk; // 5120 bytes > 4096 cap
    })(),
  });
  assert.equal(res.status, 413);
});

test("OPTIONS/HEAD get a CORS-enabled 204; other methods get 405", async () => {
  const options = await fetch(`${app.base}/api/doh/dns-query`, { method: "OPTIONS" });
  assert.equal(options.status, 204);
  assert.equal(options.headers.get("access-control-allow-origin"), "*");

  const head = await fetch(`${app.base}/api/doh/dns-query`, { method: "HEAD" });
  assert.equal(head.status, 204);

  const put = await fetch(`${app.base}/api/doh/dns-query`, {
    method: "PUT",
    headers: { "content-type": DNS_MESSAGE },
    body: VALID_QUERY,
  });
  // PUT is not exported by the route, so Next's router answers 405 itself.
  assert.equal(put.status, 405);
});

test("a slow client uploading a POST body gets a bounded terminal response", async () => {
  const port = Number(new URL(app.base).port);
  const status = await new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: "/api/doh/dns-query", method: "POST", headers: { "content-type": DNS_MESSAGE } },
    );
    let timer;
    let settled = false;
    const finish = (error, statusCode) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearInterval(timer);
      if (error) {
        // A response-side error can happen while the client is still writing;
        // tear down the request too, rather than leaving the socket uploading.
        req.destroy();
        reject(error);
      } else {
        resolve(statusCode);
      }
    };

    req.on("response", (res) => {
      const statusCode = res.statusCode;
      res.once("end", () => {
        finish(null, statusCode);
        // A transport-level timeout may answer before the trickle completes.
        // Stop uploading and release the socket once that response is drained.
        req.destroy();
      });
      res.once("error", (error) => finish(error));
      res.resume();
    });
    req.on("error", (error) => finish(error));
    // Trickles a VALID query for well over MAX_BODY_READ_MS (1s). With proxy.ts
    // in the pipeline Next.js buffers the request body before the route runs,
    // so the body-read deadline applies post-buffering: a streaming-enforced
    // server answers 408, a buffering one proxies the completed query (200).
    // The 408 path itself is unit-tested with synthetic slow bodies.
    let offset = 0;
    timer = setInterval(() => {
      if (settled) return;
      const end = Math.min(offset + 4, VALID_QUERY.length);
      req.write(VALID_QUERY.subarray(offset, end));
      offset = end;
      if (offset >= VALID_QUERY.length) {
        clearInterval(timer);
        timer = undefined;
        req.end();
      }
    }, 400);
  });
  assert.ok([200, 408].includes(status), `expected 200 or 408, got ${status}`);
});

test("a POST body still incomplete after the 10 s transport request timeout gets 408", { timeout: 30_000 }, async () => {
  const port = Number(new URL(app.base).port);
  const started = performance.now();
  const status = await new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: "/api/doh/dns-query", method: "POST", headers: { "content-type": DNS_MESSAGE, "content-length": String(VALID_QUERY.length) } },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    // The server may close the socket right after its 408.
    req.on("error", (error) => (error.code === "ECONNRESET" || error.code === "EPIPE" ? resolve("reset") : reject(error)));
    req.write(VALID_QUERY.subarray(0, 4)); // ...and never the rest
  });
  const elapsed = performance.now() - started;
  assert.ok(status === 408 || status === "reset", `expected 408, got ${status}`);
  assert.ok(elapsed >= 9_000 && elapsed < 20_000, `bounded by the preload's request timeout, took ${elapsed} ms`);
});

test("a chunked body over the buffered cap is still rejected (413), even when it starts with a valid query", async () => {
  const res = await fetch(`${app.base}/api/doh/dns-query`, {
    method: "POST",
    headers: { "content-type": DNS_MESSAGE },
    duplex: "half",
    body: (async function* () {
      yield VALID_QUERY;
      yield Buffer.alloc(8_192);
    })(),
  });
  assert.equal(res.status, 413);
});

test("unreachable upstream surfaces a generic 502", async () => {
  const res = await fetch(`${failingApp.base}/api/doh/dns-query?dns=${VALID_QUERY_B64}`);
  assert.equal(res.status, 502);
});

test("unknown provider ids get 404 from the router", async () => {
  const res = await fetch(`${app.base}/api/doh/not-a-provider/dns-query?dns=${VALID_QUERY_B64}`);
  assert.equal(res.status, 404);
});

test("TRUST_PROXY_HEADERS=1: the limit applies per X-Forwarded-For client", async () => {
  for (let i = 0; i < LIMIT; i += 1) {
    assert.equal(await rawGet(trustedApp.base, DOH_PATH, { headers: { "x-forwarded-for": "203.0.113.1" } }), 200);
  }
  assert.equal(await rawGet(trustedApp.base, DOH_PATH, { headers: { "x-forwarded-for": "203.0.113.1" } }), 429);
  assert.equal(await rawGet(trustedApp.base, DOH_PATH, { headers: { "x-forwarded-for": "203.0.113.2" } }), 200);
});

test("TRUST_PROXY_HEADERS=0: the limit applies per socket address and forged headers do not help", async () => {
  for (let i = 0; i < LIMIT; i += 1) {
    const headers = { "x-forwarded-for": `198.51.100.${i}`, "x-real-ip": `192.0.2.${i}`, "x-doh-socket-ip": `10.9.9.${i}` };
    assert.equal(await rawGet(untrustedApp.base, DOH_PATH, { headers, localAddress: "127.0.0.1" }), 200);
  }
  const forged = { "x-forwarded-for": "198.51.100.200", "x-doh-socket-ip": "10.9.9.200" };
  assert.equal(await rawGet(untrustedApp.base, DOH_PATH, { headers: forged, localAddress: "127.0.0.1" }), 429);
  assert.equal(await rawGet(untrustedApp.base, DOH_PATH, { localAddress: "127.0.0.2" }), 200, "another source address has its own bucket");
});

test("a 429 carries Retry-After and CORS headers; preflights are never limited", async () => {
  const headers = { "x-forwarded-for": "203.0.113.1" };
  const limited = await fetch(`${trustedApp.base}${DOH_PATH}`, { headers });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) >= 1);
  assert.equal(limited.headers.get("access-control-allow-origin"), "*");
  const preflight = await fetch(`${trustedApp.base}/api/doh/dns-query`, { method: "OPTIONS", headers });
  assert.equal(preflight.status, 204);
});

test("HEAD health checks never consume the rate limit", async () => {
  const headers = { "x-forwarded-for": "203.0.113.77" };
  for (let i = 0; i < LIMIT + 3; i += 1) {
    const head = await fetch(`${trustedApp.base}/api/doh/dns-query`, { method: "HEAD", headers });
    assert.equal(head.status, 204);
  }
  assert.equal(await rawGet(trustedApp.base, DOH_PATH, { headers }), 200);
});

test("TRUSTED_PROXIES: forged X-Forwarded-For from an untrusted peer does not mint identities", async () => {
  for (let i = 0; i < LIMIT; i += 1) {
    const headers = { "x-forwarded-for": `198.51.100.${i}` };
    assert.equal(await rawGet(noProxyApp.base, DOH_PATH, { headers, localAddress: "127.0.0.1" }), 200);
  }
  const forged = { "x-forwarded-for": "198.51.100.250" };
  assert.equal(await rawGet(noProxyApp.base, DOH_PATH, { headers: forged, localAddress: "127.0.0.1" }), 429);
});
