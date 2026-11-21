# Changelog

## [2.11.0] - 2026-11-22

The project version remains 2.11.0. This entry is the latest modification log, covering the changes relative to the uploaded 2.11.0 baseline.

### Changed

- `src/lib/client-ip.ts`: when `TRUST_PROXY_HEADERS=0`, resolve identity directly from the socket peer without compiling or checking the unused trusted-proxy matcher or reading forwarding headers.
- `scripts/test-config.mjs`: add a regression test proving socket-only mode does not access trusted-proxy configuration or forwarding-header settings.
- `README.md`: document the socket-only fast path when forwarding-header trust is disabled.
- `server/socket-ip-preload.cjs`: preserve Node's native `http.createServer()` argument validation instead of coercing invalid primitive/array options into objects; only clamp the preload's default `headersTimeout`, allowing Node to reject explicitly conflicting timeout values.
- `server/socket-ip-preload.cjs`: shorten the default connection-check interval when a caller supplies a sub-second request/header timeout, so Node enforces that deadline without waiting for the full 1-second scan interval; explicitly supplied check intervals remain unchanged.
- `scripts/test-config.mjs`: cover invalid `createServer()` option arguments, explicitly conflicting timeout values, short request/header deadlines, and preservation of an explicitly configured check interval under the preload.
- `scripts/docker-smoke-test.mjs`: verify the complete relayed DNS wire response against the mock answer, not only the HTTP status and content type; this prevents an empty or corrupted `application/dns-message` response from passing the container smoke test.

- `src/lib/doh.ts`: provider routes build their options directly from `DOH_PROVIDERS`; the intermediate normalized-provider map was removed (same routes, same upstreams).
- `src/lib/doh.ts`: when every failover upstream is open, the already-normalized upstream list is reused rather than normalized a second time per request.
- `src/lib/doh.ts`: `relayedMaxAge` handles a missing `Age` with a single code path in both the fast and the BigInt branch. Results are unchanged (checked against an independent BigInt oracle over 3,000 random `max-age`/`Age` pairs).
- `src/lib/doh.ts`: circuit-breaker failure counters now saturate at the three-failure threshold. Values above the threshold were never used by breaker decisions and could grow across repeated failed probes.
- `src/lib/dns.ts`: the NSAP-PTR (type 23) layout entry is in numeric order in the RDATA layout table. No behavior change.
- `README.md`: clarify the provisional DELEG-family RR type assignments: IANA lists DELEGPARAM type 54 as temporary, while the current DELEG draft requests type 61440 for DELEG and leaves the next DELEGPARAM value TBD. No DNS parser behavior change.

### Verification

- Unit suites (the eight files run by `npm test`): 155/155 pass on Node.js 22.16.0 using the available global TypeScript 5.8.3 compiler for test transpilation; this includes the socket-only client-identity fast-path regression and the prior DNS, breaker, preload and transport tests. The project's locked dependency tree was checked with `npm ls --package-lock-only --all --depth=0`, but the runtime dependencies were not installed.
- Round-six audit: all 49 project files were re-read from the ordered archive merge; the DELEG-family type-code documentation was checked against the IANA DNS Parameters registry (updated 2026-11-18) and draft-ietf-deleg-13. No additional source-code deletion or runtime change was justified by the evidence.
- The full project type check, lint, `next build`, integration suite and Docker build/smoke test remain unverified in this environment because the Next.js, ESLint and lockfile-pinned TypeScript packages and Docker engine are unavailable.
