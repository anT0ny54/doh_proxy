/**
 * Docker container smoke test, shared by .github/workflows/ci.yml and
 * .github/workflows/docker-publish.yml.
 *
 * Usage: node scripts/docker-smoke-test.mjs <image> [timeoutSeconds=60]
 *
 * Starts the local mock upstream, runs <image> on the host network with
 * HAGEZI_UPSTREAM_ENDPOINTS pointing at it, and sends a real DoH GET. The test
 * passes only when the status, content type and complete DNS wire response
 * match the mock answer, so a broken standalone bundle or socket-IP preload
 * fails here (not just "the home page loads").
 * The container and the mock are always cleaned up, whatever the outcome; a
 * stale container with the same name from an interrupted run is removed first.
 */
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { DNS_MESSAGE, validQuery, validResponse } from "./lib/dns-fixtures.mjs";
import { startMockUpstream } from "./lib/mock-upstream.mjs";

const MOCK_PORT = 18053;
const APP_PORT = 18367;
const CONTAINER = "doh-proxy";
const EXPECTED = `200 ${DNS_MESSAGE}`;

const image = process.argv[2];
const timeoutSeconds = Number(process.argv[3] ?? 60);
const timeoutMs = timeoutSeconds * 1_000;
if (!image || !Number.isFinite(timeoutMs) || timeoutMs < 1) {
  console.error("usage: node scripts/docker-smoke-test.mjs <image> [timeoutSeconds=60]");
  process.exit(2);
}

const docker = (...args) => spawnSync("docker", args, { stdio: "inherit" });

const query = validQuery();
const expectedBody = Buffer.from(validResponse(query));
const url = `http://127.0.0.1:${APP_PORT}/api/doh/dns-query?dns=${Buffer.from(query).toString("base64url")}`;
const mock = await startMockUpstream(MOCK_PORT);
let started = false;
let licenseOk = false;
let result = "no response";

try {
  // A container left over from an interrupted run would make `docker run` fail
  // on the name clash, and the failure would be misreported as a broken image.
  spawnSync("docker", ["rm", "-f", CONTAINER], { stdio: "ignore" });
  started =
    docker(
      "run", "-d", "--name", CONTAINER, "--network", "host",
      "-e", `PORT=${APP_PORT}`,
      "-e", `HAGEZI_UPSTREAM_ENDPOINTS=http://127.0.0.1:${MOCK_PORT}/dns-query`,
      image,
    ).status === 0;

  // The runtime image is a distributed copy of the program; keep its license
  // text alongside the standalone server and fail the smoke test if omitted.
  if (started) {
    licenseOk = docker(
      "exec", CONTAINER, "node", "-e",
      "const fs = require('node:fs'); const license = fs.statSync('/app/LICENSE'); if (!license.isFile() || license.size === 0) process.exit(1)",
    ).status === 0;
    if (!licenseOk) result = "container is missing /app/LICENSE";
  }

  const deadline = performance.now() + timeoutMs;
  while (started && licenseOk && result !== EXPECTED) {
    const remainingMs = deadline - performance.now();
    if (remainingMs < 1) break;

    try {
      // A single stalled fetch must not outlive the user-supplied readiness
      // deadline; cap it at 3 s or the remaining whole-millisecond budget.
      const signal = AbortSignal.timeout(Math.min(3_000, Math.floor(remainingMs)));
      const response = await fetch(url, { signal });
      const body = Buffer.from(await response.arrayBuffer());
      if (performance.now() >= deadline) {
        result = "readiness deadline exceeded";
        break;
      }
      const responseSummary = `${response.status} ${response.headers.get("content-type")}`;
      const bodyMatches = body.equals(expectedBody);
      result = responseSummary === EXPECTED && bodyMatches
        ? EXPECTED
        : `${responseSummary}; DNS payload ${bodyMatches ? "matched" : `mismatched (${body.length} bytes)`}`;
    } catch (error) {
      result = String(error?.cause?.code ?? error?.message ?? error);
    }

    const pauseMs = deadline - performance.now();
    if (result !== EXPECTED && pauseMs > 0) await delay(Math.min(1_000, Math.ceil(pauseMs)));
  }
} finally {
  if (started) docker("logs", CONTAINER);
  docker("rm", "-f", CONTAINER);
  mock.closeAllConnections();
  await new Promise((resolve) => mock.close(resolve));
}

if (result !== EXPECTED) {
  console.error(`Container did not answer a DoH query (got: ${started ? result : "docker run failed"})`);
  process.exit(1);
}
console.log(`Container answered a DoH query (${result})`);
process.exit(0);
