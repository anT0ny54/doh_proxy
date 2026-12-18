# Changelog

## [2.11.2]

### Modification log

- `src/lib/doh.ts`: the two upstream request header sets (GET and POST) are built once at module load instead of on every upstream attempt. `fetch()` copies them, so sharing is safe. Behavior is unchanged.
- `src/proxy.ts`: comment corrected. OPTIONS and HEAD pass through to the route, which answers 204; the proxy does not answer them itself. Behavior is unchanged.
- `README.md`: the `X-Forwarded-For` fallback is described as it works: an unusable entry skips that header, the next name in `CLIENT_IP_HEADERS` is tried, and the socket address is used only when no header yields an address.
- `scripts/test-doh.mjs`: comment corrected for the body-cancellation bound (25 ms cancel timeout, 1 s ceiling).
- `scripts/test-rate-limit.mjs`: comment corrected: the previous window weighs 100% at the window boundary, not about 98%.
- `package.json`, `package-lock.json`: unchanged. The version remains 2.11.2.

### Review scope and result

- All project files were read: source, tests, configuration, workflows, README, CHANGELOG, the socket-IP preload and the Dockerfile.
- Dead code: none found. TypeScript with `noUnusedLocals` and `noUnusedParameters` reports no unused locals, parameters or imports in `src/`, and the same check on the test scripts and the preload reports none. Every export has a consumer. No CSS rule is unused.
- Bugs: no functional defect was found. The DNS parser survived 900,000 mutated inputs and the client-IP and header parsers 200,000 inputs without an exception. The socket preload splits a body at exactly 4097 bytes and records the peer address.
- Conflicts: README and code disagreed on the `X-Forwarded-For` fallback order (fixed). Three test and source comments disagreed with their assertions or with the code (fixed). The README's lockfile version claims match `package-lock.json`.

### Verification

- Unit tests: 160/160 pass (`npm test`), identical before and after this change.
- Integration tests: 16 declared; not run in this environment because the Next.js build dependencies are not installed.
- `npm run lint`, `npm run typecheck`, `npm run build`, the Docker build and the Docker smoke test: not run in this environment. CI runs them on push.

### Open items (not changed in this release)

- The lockfile pins ESLint 9.39.5, which is past end-of-life. Migrate ESLint together with `eslint-plugin-import`, `eslint-plugin-jsx-a11y` and `eslint-plugin-react`, which currently declare peer ranges that stop at ESLint 9.
- `docker-publish.yml` builds the image twice (once for the smoke test, once to push). Pushing the smoke-tested image instead would save a build; not changed because the CI change cannot be verified here.
- On managed platforms (Vercel, Netlify), an oversized chunked POST body can reach the route truncated to a valid-looking prefix, because the socket-IP preload that splits the crossing chunk is not loaded there. Documented in the README; not changed.
