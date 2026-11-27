# Changelog

## [2.11.0] - 2026-11-27

The project version remains 2.11.0. This is the latest modification log for the uploaded 2.11.0 project; no subsequent release or version is introduced.

### Modification log (2026-11-28)

- `src/lib/client-ip.ts`: when `TRUST_PROXY_HEADERS=0`, resolve identity directly from the socket peer without compiling or checking the unused trusted-proxy matcher or reading forwarding headers.
- `scripts/test-config.mjs`: add a regression test proving socket-only mode does not access trusted-proxy configuration or forwarding-header settings.
- `README.md`: document the socket-only fast path when forwarding-header trust is disabled.
- `server/socket-ip-preload.cjs`: preserve Node's native `http.createServer()` argument validation instead of coercing invalid primitive/array options into objects; only clamp the preload's default `headersTimeout`, allowing Node to reject explicitly conflicting timeout values.
- `server/socket-ip-preload.cjs`: shorten the default connection-check interval when a caller supplies a sub-second request/header timeout, so Node enforces that deadline without waiting for the full 1-second scan interval; explicitly supplied check intervals remain unchanged.
- `scripts/test-config.mjs`: cover invalid `createServer()` option arguments, explicitly conflicting timeout values, short request/header deadlines, and preservation of an explicitly configured check interval under the preload.
- `scripts/docker-smoke-test.mjs`: verify the complete relayed DNS wire response against the mock answer, not only the HTTP status and content type.
- `src/lib/doh.ts`: provider routes build their options directly from `DOH_PROVIDERS`; the intermediate normalized-provider map was removed without changing routes or upstreams.
- `src/lib/doh.ts`: when every failover upstream is open, reuse the already-normalized upstream list rather than normalizing it again per request.
- `src/lib/doh.ts`: simplify the `relayedMaxAge` missing-`Age` path while preserving results (checked against an independent BigInt oracle over 3,000 random `max-age`/`Age` pairs).
- `src/lib/doh.ts`: cap circuit-breaker failure counters at the three-failure threshold; larger values are not used by breaker decisions.
- `src/lib/dns.ts`: put the NSAP-PTR (type 23) layout entry in numeric order in the RDATA layout table; no behavior change.
- `README.md`: correct the provisional DELEG-family code-point note. The IANA DNS Parameters registry (last updated 2026-11-18) lists type 54 (DELEGPARAM) and type 61440 (DELEG) as temporary registrations dated 2026-10-16 and expiring 2027-10-16, with registry references to `draft-ietf-deleg-12`; the latest `draft-ietf-deleg-13` still requests 61440 for DELEG and leaves the DELEGPARAM value TBD.
- `README.md`: correct the stale locked `eslint-config-next` version from 16.4.5 to 16.4.6; clarify that ESLint 10.x is now current while the locked ESLint plugins still cap their peer ranges at ESLint 9.
- `README.md`: clarify that the unit-test transpiler imports the project-local TypeScript package, so reproducible checks must use the lockfile-pinned development dependency rather than a globally installed compiler.
- `README.md`: clarify that the all-open failover recovery path deliberately bypasses the ordinary 30-second circuit-breaker cooldown and allows at most one recovery probe per upstream at a time; the cooldown still applies while another upstream remains eligible.
- `src/lib/dns.ts`: reject compression pointers in SRV Target and NAPTR Replacement names, as required by RFC 2782 and RFC 3403; these two layouts previously allowed compressed names.
- `scripts/test-dns-rdata.mjs`: add regression coverage for valid uncompressed SRV/NAPTR names and reject both bare pointers and names ending in pointers.
- `README.md`: document the SRV/NAPTR uncompressed-name rules and remove those record types from the legacy compression-permitted list.
- `CHANGELOG.md`: update review provenance to the current input set (`doh_proxy-main.zip`, `doh_proxy-pass2-modified-files.zip` and `doh_proxy-pass5-modified-files.zip`); retain the single latest 2.11.0 release/modification record.
- `README.md`: add `npm ls --package-lock-only --all --depth=0` as a no-install check for the lockfile's declared top-level dependency tree.
- `README.md`: identify ESLint 10.16.0 as the current supported release checked on 2026-11-28, linking to the official release notes; retain the warning that the lockfile-pinned lint plugins still declare ESLint 9-only peer ranges.
- Sixth-pass review of the selected base + pass 2 + pass 5 merge: all 49 files were re-read and cross-checked; no further production-code bug, dead/redundant code, file conflict or evidence-backed runtime optimization was found, so no application-code change was made. The pass 5 documentation supersedes the pass 2 README/CHANGELOG, while the pass 2 DNS parser and regression test remain in the merged tree.

### Verification (2026-11-28)

- Sixth-pass review used exactly `doh_proxy-main.zip`, `doh_proxy-pass2-modified-files.zip` and `doh_proxy-pass5-modified-files.zip` (base → pass 2 → pass 5). The merged project contains 49 files. The source, tests, scripts, workflows, documentation, license and dependency lockfile were reviewed; no further production-code changes were warranted. A source reference scan found all 82 CSS class selectors in use.
- `npm test`: 156/156 tests passed on Node.js 22.16.0. Project dependencies were not installed; the test helper temporarily resolved `typescript` through a local symlink to the globally available TypeScript 5.8.3. The lockfile pins TypeScript 6.0.3, so this confirms test behavior but is not a pinned-toolchain run.
- All 14 project `.mjs`/`.cjs` files passed `node --check`. The complete lockfile parses (399 package records including the root); its root version, engines, dependencies and devDependencies match `package.json`, and `npm ls --package-lock-only --all --depth=0` succeeds for all nine top-level dependencies.
- `npm run typecheck` was attempted with global TypeScript 5.8.3 but cannot complete because Next.js, React and Node type packages are not installed; the reported missing-module/JSX errors are therefore environment-blocked and do not establish a clean type-check. `npm run lint` cannot start because ESLint is not installed. `npm run build` stops with `next: not found`. `npm run test:integration` was invoked, but all 16 cases stopped in the setup hook because `.next/BUILD_ID` is absent; no HTTP integration case ran. Docker is not installed. Registry access was unavailable in the earlier dependency-install attempt, so the pinned dependencies could not be installed in this environment.
- The lockfile pins ESLint 9.39.5, whose release line reached EOL on 2026-08-06; ESLint 10.16.0 was released on 2026-11-27 and is current. The lockfile's published `eslint-plugin-import@2.32.0`, `eslint-plugin-jsx-a11y@6.10.2` and `eslint-plugin-react@7.37.5` peer declarations still cap ESLint at v9, despite `eslint-config-next@16.4.6` accepting ESLint >=9. Do not upgrade the core alone or suppress npm peer resolution; migrate the lint stack together when compatible published versions are available.
