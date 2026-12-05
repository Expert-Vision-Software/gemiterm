# Tasks: adapt-auth-2026-11 (spec #38)

Adapt gemiterm auth to Google's 2026-11-20 changes: host-only `OSID`
requirement, RotateCookies mint, PSIDTS waiver while the secondary binding is
live. Implementation slices T1–T7 are DONE on
`integration/auth-2026-11-adaptation`; T8 (docs + this delta) closes the
change. Each slice's details live in the shared `2026-12-05` changelog entry
in `docs/auth-cookie-lifecycle.md`.

## 1. T1 — shared cookie policy module (#39)

- [x] 1.1 `src/auth/cookie-policy.ts`: `hasValidSecondaryBinding` (OSID, or APISID+SAPISID together with bare LSID — the pair alone fails, notebooklm-py #1977), `secondaryBindingIsLive` (loader-consistent expiry: epoch seconds, `<=0`/absent = session cookie = live, malformed = row does not count), `hasRequiredOsid` (row/domain-aware; `__Secure-OSID` never substitutes), `missingRequiredCookies` (tier-1 `__Secure-1PSID` + `SID` + OSID; PSIDTS reported missing only when absent AND the binding does not hold), `rotateEligible` (SID + OSID or APISID+SAPISID, deliberately without the LSID conjunct, notebooklm-py #2061). Pure module — predicates, never jar filters.
- [x] 1.2 Constants in `src/auth/auth-constants.ts`: `SID_COOKIE_NAME`, `OSID_COOKIE_NAME`, `OSID_REQUIRED_DOMAIN`, `SECURE_OSID_COOKIE_NAME`, `SECONDARY_BINDING_TRIPLE_NAMES`, `SECONDARY_BINDING_PAIR_NAMES`; `COMPANION_COOKIE_NAMES` keeps warn-set semantics.
- [x] 1.3 Invariants: `tests/auth-regression/invariant-cookie-policy.test.ts` + `tests/auth/cookie-policy.test.ts`.

## 2. T2 — post-Nov fixture jars (#40)

- [x] 2.1 `tests/auth-regression/fixtures.ts`: `postNovFullJar` (ablation row 1, incl. host-only OSID and the youtube-scope trap), `bindingOnlyNoPsidtsJar` (row 2), `noOsidJar` (rows 3/6), `expiredBindingJar` (binding-expired waiver-negative); all values `synthetic.*`.
- [x] 2.2 Cloned live-jar runbook for manual validation (no real values committed).
- [x] 2.3 Invariant: `tests/auth-regression/invariant-post-nov-fixtures.test.ts` (shape pins; T8 adds the doc-pointer block).

## 3. T3 — validator gate + SDK wire surface + status (#41)

- [x] 3.1 `CookieValidator.validate` rewritten onto `missingRequiredCookies`: raises for absent `__Secure-1PSID`, absent `SID`, absent host-only `OSID` @ `gemini.google.com` (actionable: cookie + domain + `__Secure-OSID` non-substitution + 2026-11-20 + `gemiterm auth`), absent `__Secure-1PSIDTS` when the binding is not live; the routability raise fires only while PSIDTS is required (a live binding waives presence and routability).
- [x] 3.2 SDK wire surface = full routable header: `routableCookieRows` helper shared with `session-classifier.ts` (no-drift); `toSdkCookieConfig` hands the row set to the wrapper; arming/cache keys unchanged (routable PSIDTS value or null).
- [x] 3.3 `isActive` binding-aware via the policy module (PSID + SID + OSID present AND (PSIDTS present OR binding live)); `getCookieExpiryTimestamp` untouched.
- [x] 3.4 Invariants: `invariant-validator-contract.test.ts`, `invariant-sdk-wire-surface.test.ts`, `invariant-capture-integrity.test.ts` (re-pins), `tests/auth/cookie-validation.test.ts`, `tests/infrastructure/storage.test.ts`, `tests/services/gemini-client-wrapper.test.ts`.

## 4. T4 — L1 HTTP RotateCookies rung (#42)

- [x] 4.1 `src/auth/rotation-client.ts`: POST `https://accounts.google.com/RotateCookies`, body `[0,"-0000000000000000000"]`, `Content-Type`+`Origin`+browser UA, 15 s timeout, redirects followed, injectable `fetch` (no network in CI).
- [x] 4.2 Request-jar composition strips host-scoped `OSID`/`__Secure-OSID` from the OUTBOUND header only — composition-not-filter, stored jar untouched (headline docstring + pinned invariant).
- [x] 4.3 Guards: `rotateEligible`, 60 s jar-mtime floor, per-profile in-process claim; cross-process coordination stays with the refresh-runner lock.
- [x] 4.4 Result taxonomy: minted (2xx + routable PSIDTS ⇒ CAS merge, changed rows only), withheld (2xx without ⇒ no heal, persists nothing), definitive 401 (DBSC-challenged, no L1 retry), 400 (wire-drift warn), network/timeout (typed `RotationRequestError`, swallowed). Never a liveness verdict.
- [x] 4.5 Invariants: `invariant-rotation-client.test.ts` + `tests/auth/rotation-client.test.ts`.

## 5. T5 — recovery verdict ladder (#43)

- [x] 5.1 `RecoveryRung.recover`: await in-flight → L1 (mint ⇒ re-arm, zero browser spawns) → L3 under `recover-<profile>` only on the browser-worthy set → verdict rung: classifier consulted BEFORE any fatal error; `live`/`phantom` ⇒ success (phantom is authenticated); `dead` ⇒ fatal `AuthenticationError` carrying `{profileName, sessionState: "dead"}` with the classifier-gated message; classifier throw ⇒ generic wrap, never a signed-out claim.
- [x] 5.2 Pinned-message change: the old `no change from baseline … signed out server-side` fatal is replaced by `Session for profile '<p>' confirmed signed out server-side by the live session check …`; `signed out server-side` is emitted ONLY after a `dead` verdict.
- [x] 5.3 Invariants: `invariant-rotation-single-flight.test.ts` (ladder + message + spawn-counter pins), `tests/auth/recovery.test.ts`, `invariant-capture-integrity.test.ts` (L3 behind the L1 no-mint gate).

## 6. T6 — login capture gate alignment (#44)

- [x] 6.1 `waitForGate` accepts iff observed rows hold: gemini-routable `__Secure-1PSID`, host-only `OSID` via `hasRequiredOsid`, and PSIDTS routable OR live binding — the validator's own predicates over raw browser rows (reverses fix-7's accepted risk).
- [x] 6.2 Pre-save backstop IS `validator.validate` (gate and backstop share one rule set); failing payloads never persist; pre-existing jar preserved byte-for-byte.
- [x] 6.3 `LoginUnroutableError` guidance computes missing requirements from the last observed rows; saw-evidence widened to any of PSID/PSIDTS/OSID; `confirm()` adds the OSID + binding-state line.
- [x] 6.4 Invariants: `invariant-capture-integrity.test.ts` (capture-gate policy-alignment block) + `tests/auth/cookie-session.test.ts` gate matrix.

## 7. T7 — rotation engine demotion to L1-first (#45, decision D1)

- [x] 7.1 Shared `browserFallbackWorthy` trigger set in `rotation-client.ts`; guard shapes (`rateLimited`, `inFlight`) are not browser-worthy anywhere.
- [x] 7.2 Detached runner (`refresh-runner.ts`), keepalive tick, manual `refresh()`, and recovery all attempt L1 first; L3 only on the failure set; lock/single-flight mechanics byte-identical; `browser-refresher.ts` and `playwright-cli-driver.ts` argv surfaces untouched.
- [x] 7.3 Invariants: `invariant-rotation-demotion.test.ts` (NEW), `invariant-rotation-single-flight.test.ts`, `invariant-await-rotation.test.ts`, `invariant-keepalive-baseline.test.ts`; `invariant-bunx-only-invocation.test.ts` + `invariant-cross-os-profile-guard.test.ts` unchanged.

## 8. T8 — docs + OpenSpec delta + changelog (#46)

- [x] 8.1 Lifecycle doc consistency pass: TL;DR/header dated update; §2.1 OSID taxonomy update (2026-11-20 record kept as history); §3.3 heading `UPDATED 2026-12-05` + six-probe ablation table + mint row + post-Nov accept-rule + local-gating rationale; §4 L1 row/§4.1 "what it buys" corrected to the mint reality + verdict rung documented; §5.3 withholding record kept + mint update; §8 rewritten to the implemented rule set with `src/auth/cookie-policy.ts` as executable authority; §9 canaries updated.
- [x] 8.2 Shared `2026-12-05` changelog entry references `openspec/changes/adapt-auth-2026-11`; T8 sub-entry appended; T1–T7 sub-entry invariant filenames spot-checked against `tests/auth-regression/`.
- [x] 8.3 CONTEXT.md glossary: secondary binding, live binding, withheld rotation, L1/L3 rungs, verdict rung added; Rotation / Tier 1-Tier 2 / Recovery definitions aligned.
- [x] 8.4 This delta (`specs/auth/spec.md`) — MODIFIED: validator gate, ensureSession arming, SDK cookie selection, captureLogin gate, recovery rung, keepalive; ADDED: policy module, L1 rotation client. Main specs untouched.
- [x] 8.5 Doc-pointer invariant: `invariant-post-nov-fixtures.test.ts` asserts the lifecycle doc still records the 2026-12-05 ablation, the OSID rule, the policy-module authority, and this change id.
- [x] 8.6 Verification: `bun test --isolate`, `bun run typecheck`, `bun run lint:mediation` (bash), `bun run check:auth-gate` with `GATE_BASE=$(git merge-base HEAD integration/auth-2026-11-adaptation)` all green; branch merged with the integration branch and re-run.
- [ ] 8.7 `openspec` CLI validation — SKIPPED: no `openspec` binary on PATH and `bunx openspec` unavailable in this environment; format fidelity verified by hand against `openspec/changes/chat-list-bulk-actions` and `openspec/specs/auth/spec.md`.

## 9. Deliberately left open

- [ ] 9.1 Global-install refresh before live validation: the user's `~/.bun/install/global/node_modules/gemiterm` (v3.1.1, source checkout) predates all of this — reinstall from the merged branch before any live probing (research notes §6). Live validation itself stays manual, outside CI.
- [ ] 9.2 Test-baseline update pending user confirmation: `bun test --isolate` numbers moved (T1–T7 added invariant/unit tests); per the testing protocol, `update` runs only on PASS once the user confirms the new numbers are acceptable (`docs/agents/testing-baseline.xml`).
- [ ] 9.3 Workspace/SSO OSID counter-example watch (decision D2): Workspace/SSO jar shapes were never ablated with OSID; the strict tier-1 OSID raise stands unless a real Workspace user reports a working OSID-less session — revisit only on that evidence.
- [ ] 9.4 Periodic re-verification canaries: RotateCookies withholding is account/session-dependent (§5.3 update) — re-run the mint probe on affected accounts periodically; PSIDTS-waiver replication against `MaZiqc`/`StreamGenerate` (the 2026-12-05 probes were init-GET only).
