# Changelog

## [2.11.3]

### Modification log

Full review pass on the existing 2.11.3 release. The version is not bumped.

- `CHANGELOG.md`: rewritten to this review's modification log only.
- No other file was modified. No source, test, script, workflow, configuration, Dockerfile, lockfile or README change was needed. The README was checked claim by claim against the code and the lockfile and is accurate as written.

### Review findings

- Read every source, test, script, workflow and configuration file in full: `src/`, `server/`, `scripts/`, `.github/workflows/`, `Dockerfile`, `.dockerignore`, `.gitignore`, `.gitattributes`, `next.config.ts`, `tsconfig.json`, `eslint.config.mjs`, `netlify.toml`, `package.json`, `README.md`, `CHANGELOG.md` and `keep-alive.txt`.
- Not read line by line, and checked programmatically instead: `package-lock.json` (generated, 6,244 lines; root manifest matches `package.json`, the lockfile is version 3, and the `@next/swc-linux-x64-gnu` and `@next/swc-linux-x64-musl` entries are present) and `LICENSE` (standard AGPL-3.0 text, confirmed by its header and closing lines).
- Bugs and conflicts: none found. The DNS validator, DoH handler, circuit breaker, client identity, rate limiter and socket-IP preload were read against their tests and behave as documented.
- Dead and redundant code: none found. A strict type check with `--noUnusedLocals --noUnusedParameters` passes over `src/lib/` and `src/proxy.ts`, with the Next.js types stubbed. Every CSS class defined in `globals.css` is used, every class used is defined, and the only single-reference exports are the framework-required `metadata` and `viewport`.
- Documentation: the README's version, lockfile and peer-range claims match `package-lock.json`. Its rate-limiter worst-case figures (19 for a limit of 10, 199 for 100, 9 for 5 over 1-second windows) were reproduced exactly.
- Optimization: not warranted. Per-request hot paths measured in this environment cost well under a microsecond each (`parseQuery` about 210 ns, `isValidDnsResponse` about 150 ns, `RateLimiter.check` about 410 ns, `getClientIp` about 15 ns), against an upstream round trip of milliseconds. Changes at this scale would add regression risk without a measurable gain.

### Verification

Node.js v22.24.0, TypeScript 6.0.3 (the version in the lockfile).

- Unit suites (the eight suites `npm test` runs, with `--expose-gc`): 162/162 pass, before and after this review.
- Strict type check of `src/lib/` and `src/proxy.ts` with `--strict --noUnusedLocals --noUnusedParameters`: no diagnostics.
- Randomized checks, run as scratch scripts and not added to the repository:
  - Rate limiter: no dishonest `Retry-After` in 1,498 limit events (a request at `now + Retry-After` is admitted when the history is replayed).
  - DNS validator: no false rejections in 20,000 well-formed responses with mixed record types and backward compression pointers; no false accepts in 12,000 truncated or trailing-byte variants.
- Structured files: all JSON, YAML and TOML configuration files parse.

Not run in this environment, which has no network access, no installed dependencies (`node_modules`), no Next.js build and no Docker: `npm run lint`, `npm run build`, `npm run test:integration`, `npm audit`, the Docker build and the Docker smoke test. CI runs all of them on the next push.

External facts were not re-checked offline: the IANA DNS registry entries and their dates, the platform header behavior described for Vercel, and the ESLint and Next.js release dates quoted in the README.

### Open items

- The lockfile pins ESLint 9.39.5, which is end-of-life. Moving to ESLint 10 needs compatible versions of `eslint-plugin-import`, `eslint-plugin-jsx-a11y` and `eslint-plugin-react` first.
- Failover policy for SERVFAIL: a valid SERVFAIL is relayed, not retried. Changing this would replay the query to other upstreams, which the design deliberately avoids. Owner decision.
- On managed platforms (Vercel, Netlify) the socket-IP preload does not run, so an oversized chunked POST can reach the route as a truncated prefix. Documented in the README.
- The rate limiter is a weighted two-window approximation. Its worst case is just under twice the limit within one rolling window (documented and tested).
