# Changelog

## [2.11.1]

### Modification log

- `src/lib/dns.ts`: `isValidDnsResponse` compares the transaction ID before walking the answer's records, so a mismatched answer is rejected without full validation. The same check rejects a message shorter than the 12-byte header before it is read. Accepted and rejected results are unchanged; only the order of the checks differs.
- `src/components/CopyButton.tsx`: a clipboard write that finishes after the button has unmounted no longer starts the 1.6-second status-reset timer or updates state.
- `scripts/test-dns.mjs`: regression case for a response shorter than the DNS header, with and without a parsed query.
- `README.md`: review record and checklist updated to this pass.

### Verification

- Node.js 22 with TypeScript 6.0.3 (the version in the lockfile): `node --expose-gc --test` on the eight unit suites passes 158/158 (157 on the unmodified tree plus the new case).
- `tsc` with `--noUnusedLocals --noUnusedParameters` over `src/` reports no unused-symbol diagnostics.
- Not run in this environment (no network access to install dependencies, no Docker daemon): `npm ci`, `npm run lint`, `npm run build`, `npm run test:integration` and the Docker smoke test. CI runs them on push.
