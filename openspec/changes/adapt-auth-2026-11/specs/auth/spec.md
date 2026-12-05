## MODIFIED Requirements

### Requirement: CookieValidator enforces two-tier session validation

The `src/auth/cookie-validation.ts` collaborator MUST derive every tier-1 decision from the shared cookie policy module (`src/auth/cookie-policy.ts`, ported from notebooklm-py `cookie_policy` #2534): a jar is valid only when `missingRequiredCookies(names, rows)` is empty. Tier 1 MUST raise a typed `SessionValidationError` when `__Secure-1PSID` is absent; when `SID` is absent; when the host-only `OSID` is absent — name exactly `OSID` with domain `gemini.google.com` (Google's 2026-11-20 app-host requirement; `__Secure-OSID` MUST NOT substitute, and the check MUST be row/domain-aware whenever storage rows are available, with a best-effort name-only fallback when they are not); or when `__Secure-1PSIDTS` is absent while the secondary binding is incomplete or expired. The secondary binding is complete when `OSID` is present, or when `APISID`+`SAPISID` are present together with bare `LSID`; it is live when the binding rows are unexpired, expiry read the way the loader reads it (epoch seconds; `<=0`/absent = session cookie = live; malformed = the row does not count). A live binding MUST waive both the PSIDTS presence requirement and any routability expectation on its rows. When `__Secure-1PSIDTS` is required (binding not live), it MUST additionally be present and RFC-6265-routable to `gemini.google.com` — the routability raise (naming the present scopes) fires only in that case. Every tier-1 raise MUST be actionable: name the missing cookie (and, for OSID, the required domain and the `__Secure-OSID` non-substitution), state the `gemiterm auth` remedy, and for OSID reference the 2026-11-20 change. The rationale for the local OSID raise is local-operability: the app host 302s an OSID-less jar to `accounts.google.com/ServiceLogin`, so the session classifier would classify it dead anyway — the gate fails earlier with a better message, it does not change the verdict. Tier 2 MUST log at most one warning per process when the companion set (`SID`, `HSID`, `SSID`, `APISID`, `SAPISID`, `SIDCC`, `NID`) is absent - a hedge for un-ablated surfaces, never a gate. Local `expires` values MUST NOT be treated as a validity signal beyond the binding-liveness and routability rules above.

#### Scenario: Tier 1 raises on missing PSIDTS while the binding is not live

- **WHEN** a jar without `__Secure-1PSIDTS` whose secondary binding is incomplete or expired is validated
- **THEN** validation rejects with the typed tier-1 error naming the incomplete-binding reason and the `gemiterm auth` remedy

#### Scenario: A live binding waives the PSIDTS requirement

- **WHEN** a jar with `__Secure-1PSID`, `SID`, host-only `OSID`, and a complete unexpired secondary binding holds zero `__Secure-1PSIDTS` rows
- **THEN** validation passes (the 2026-12-05 ablation row-2 shape) and no routability expectation is applied to the absent rows

#### Scenario: Tier 1 raises on present-but-unroutable PSIDTS while it is required

- **WHEN** the secondary binding is not live and the jar holds a `__Secure-1PSIDTS` whose domain scope would not be sent to `gemini.google.com`
- **THEN** validation rejects with the typed tier-1 routability error naming the present scopes

#### Scenario: Tier 1 raises on a missing host-only OSID with an actionable message

- **WHEN** a jar without `OSID` @ `gemini.google.com` is validated (including a jar that holds `__Secure-OSID` instead)
- **THEN** validation rejects with the typed tier-1 error naming `OSID`, the domain `gemini.google.com`, the `__Secure-OSID` non-substitution, Google's 2026-11-20 change, and `Run 'gemiterm auth' to authenticate.`

#### Scenario: Tier 2 warns once for a companion-less jar

- **WHEN** a jar carrying every tier-1 requirement but no other companions is validated twice in one process
- **THEN** validation passes both times and the tier-2 warning is logged exactly once

### Requirement: CookieSession.ensureSession arms from the on-disk jar

`ensureSession(profile)` MUST load the profile's stored jar, run tier validation, and return the armed cookies without any network call or browser launch when the jar is fresh (storage mtime within 30 minutes). When the jar's mtime exceeds 30 minutes, the method MUST spawn a detached refresh-runner process for the profile (fire-and-forget) and STILL return the on-disk armed cookies immediately - the current command is never blocked on the browser. The stored jar MUST satisfy the tier-1 policy rule (see the CookieValidator requirement) before arming: a jar missing a tier-1 requirement (for example a pre-2026-11-20 jar without `SID` or host-only `OSID`) MUST reject with the validator's typed error - jar shape alone is not repaired silently, and the actionable message points at `gemiterm auth`.

#### Scenario: Fresh jar arms with zero added latency

- **WHEN** `ensureSession("p")` is called and the profile's `storage_state.json` mtime is under 30 minutes old and the jar satisfies the tier-1 policy rule
- **THEN** the resolved cookies equal the on-disk jar, no refresh-runner process is spawned, and neither the refresher nor the classifier is invoked

#### Scenario: Stale jar arms immediately and spawns a detached refresh

- **WHEN** `ensureSession("p")` is called and the jar mtime is over 30 minutes old
- **THEN** the method resolves with the on-disk cookies without waiting, and exactly one detached refresh-runner process is spawned for profile `p`

#### Scenario: Pre-Nov jar fails validation instead of arming

- **WHEN** `ensureSession("p")` is called and the stored jar contains only `__Secure-1PSID` + `__Secure-1PSIDTS` (a legacy pre-2026-11-20 shape with no `SID`/`OSID`)
- **THEN** the call rejects with the validator's typed tier-1 error naming the missing requirements and the `gemiterm auth` remedy

### Requirement: SDK cookie selection prefers the gemini.google.com-routable scope

The rotation baseline and any per-name cookie value MUST be derived by selecting the cookie that is RFC-6265-routable to `gemini.google.com`, never the first cookie by name. A jar that holds `__Secure-1PSID`/`__Secure-1PSIDTS` at both `.youtube.com` and `.google.com` scopes MUST yield the `.google.com` values (the `.youtube.com` values are a different session and fail Gemini auth). When no cookie of the name is routable to `gemini.google.com`, selection MUST fall back to any name match rather than returning null for an otherwise-present cookie. The SDK client's wire surface MUST be the FULL set of jar rows routable to `gemini.google.com` — every name, including host-only `OSID` and companions — computed by the shared `routableCookieRows` helper and identical to the header the session classifier sends (no-drift invariant); the SDK MUST NOT be wired with `__Secure-1PSID`(+`__Secure-1PSIDTS`) only, because Google's 2026-11-20 rule 302s that narrow surface even on a perfect jar.

#### Scenario: google.com scope wins over an earlier youtube.com sibling

- **WHEN** a jar holds `__Secure-1PSID` and `__Secure-1PSIDTS` at `.youtube.com` (earlier in the jar) and at `.google.com` (later), with different values
- **THEN** the armed baseline and refresh baseline resolve to the `.google.com` values

#### Scenario: fallback to any name match when nothing is routable

- **WHEN** a jar holds a same-name cookie whose domain is not routable to `gemini.google.com`
- **THEN** selection falls back to that cookie's value (never `undefined`/`null` for a present cookie)

#### Scenario: SDK receives every routable row, not a 2-cookie surface

- **WHEN** the SDK config is built from a jar whose gemini-routable rows include `SID`, `__Secure-1PSID`, host-only `OSID`, `APISID`, `SAPISID`, and `LSID`
- **THEN** the SDK client's cookie surface contains every one of those rows (the host-only OSID included), matching the classifier's Cookie header

#### Scenario: a PSIDTS-less jar still produces the full wire surface

- **WHEN** the SDK config is built from a jar with no `__Secure-1PSIDTS` rows but a live secondary binding
- **THEN** the SDK client's cookie surface still carries every other routable row and no PSIDTS entry

### Requirement: CookieSession.captureLogin captures the full browser jar (gate is not payload)

`captureLogin(profile)` MUST open a headed browser (`https://gemini.google.com/app`) after printing a one-shot notification (containing `Opening headed browser` and the app URL, without blocking on input), poll the session's cookie list until the observed rows satisfy the post-Nov accept condition — a gemini-routable `__Secure-1PSID` (unchanged), the required host-only `OSID` row via the policy module's `hasRequiredOsid` (`__Secure-OSID` MUST NOT substitute), AND `__Secure-1PSIDTS` routable OR a live secondary binding over the observed rows — within the 5-minute timeout, and then persist the COMPLETE browser storage state captured via `state-save` as the payload - filtered by domain (`.google.com`, `.youtube.com`, `accounts.google.com`) and by nothing else. No cookie-name filtering may exist in the capture path. Before persisting, the filtered payload MUST pass `CookieValidator.validate`; a payload that fails validation MUST NOT be persisted and `captureLogin` MUST reject with a typed unroutable-capture error, leaving any pre-existing jar byte-for-byte unchanged. On gate timeout with any gate cookie name (`__Secure-1PSID`, `__Secure-1PSIDTS`, or `OSID`) observed at any scope but never satisfying the gate, `captureLogin` MUST reject with the same typed unroutable-capture error whose guidance computes the missing requirements from the last observed rows; on timeout without any gate cookie name observed at all it MUST reject with the typed timeout error. The browser session MUST be closed in a `finally` block on every path. On success the method MUST print a confirmation containing the captured cookie count, the expiry derived from `__Secure-1PSIDTS.expires` when present, and one dim line reporting the OSID check and the secondary-binding state.

#### Scenario: A binding-only capture satisfies the gate; payload is the full jar

- **WHEN** the cookie list reports a gemini-routable `__Secure-1PSID`, the host-only `OSID` row, and a live secondary binding, with zero PSIDTS rows, while the browser also holds `SID`, `HSID`, `SSID`, `APISID`, `SAPISID`, `NID`
- **THEN** the gate accepts, the persisted jar contains all of those cookies including the PSIDTS-less shape (payload is never filtered to the gate set), and the confirmation reports the full count

#### Scenario: An OSID-less capture never satisfies the gate

- **WHEN** the cookie list reports `__Secure-1PSID`/`__Secure-1PSIDTS` routable but no `OSID` @ `gemini.google.com` row within the timeout
- **THEN** `captureLogin` rejects with the typed unroutable-capture error whose guidance names `OSID` @ `gemini.google.com` (and the `__Secure-OSID` non-substitution) plus the remedy, nothing is persisted, and any pre-existing jar is byte-for-byte unchanged

#### Scenario: YouTube-scoped cookies never satisfy the gate

- **WHEN** the cookie list reports `__Secure-1PSID`/`__Secure-1PSIDTS` only at a `.youtube.com` scope (a persistent profile's pre-existing sibling session) and no gemini-routable pair appears within the timeout
- **THEN** `captureLogin` rejects with the typed unroutable-capture error, nothing is persisted, and any pre-existing jar is byte-for-byte unchanged

#### Scenario: Payload failing validation is never persisted

- **WHEN** the gate has accepted but the `state-save` payload fails `CookieValidator.validate` (for example the payload lacks the host-only `OSID` row)
- **THEN** `saveFullJar` is not invoked, `captureLogin` rejects with the typed unroutable-capture error, and any pre-existing jar is byte-for-byte unchanged

#### Scenario: Notification prints and does not block

- **WHEN** `captureLogin` begins
- **THEN** console output contains `Opening headed browser` and `https://gemini.google.com/app`, and the browser launch proceeds without reading stdin

#### Scenario: Browser closed even when the gate times out

- **WHEN** the gate condition never appears within the timeout
- **THEN** the driver's session close is still invoked and the call rejects with the typed timeout or unroutable-capture error per the observed-name rule

### Requirement: CookieSession refresh-and-retry recovery rung

The `src/auth/recovery.ts` collaborator MUST implement recovery as a verdict ladder, cheapest first: (1) await any in-flight detached rotation (unchanged facade behavior); (2) attempt the L1 HTTP `RotateCookies` rung once via the shared `RotationClient` — a mint resolves recovery with a re-arm and MUST NOT open any browser; (3) attempt the L3 browser rotation (`BrowserRefresher.rotatePsidts` under the caller-scoped session name `recover-<profile>`) at most once, ONLY when the L1 outcome is browser-worthy (`ineligible`, `withheld`, definitive `401`, or failure — the shared `browserFallbackWorthy` set; the guard shapes `rateLimited` and `inFlight` MUST NOT trigger the browser); (4) run the verdict rung: the session classifier (init GET + listChats) MUST be consulted BEFORE any fatal error, and its verdict decides — `live` or `phantom` (a signed-in session with zero chats) MUST resolve recovery with the re-armed session and no error, while only a `dead` verdict MAY produce the fatal `AuthenticationError`. The fatal error MUST state that the session was confirmed signed out server-side by the live session check, point at `gemiterm auth`, and carry `{ profileName, sessionState: "dead" }`; the string "signed out server-side" MUST be emitted ONLY after a confirming `dead` verdict — rotation failure alone is never signed-out evidence (doc anti-pattern 3). A classifier that throws or is unreachable MUST surface the underlying failure via the generic `Session refresh failed ...` wrap instead of any signed-out claim.

#### Scenario: An L1 mint resolves recovery without a browser

- **WHEN** recovery runs and the L1 `RotationClient.rotate` call mints a fresh routable PSIDTS
- **THEN** recovery re-arms from the persisted jar and resolves without opening any browser session (zero browser spawns)

#### Scenario: L3 fires only on a browser-worthy L1 outcome

- **WHEN** the L1 outcome is `withheld` (or ineligible/definitive-401/failed)
- **THEN** exactly one browser rotation runs under the session name `recover-<profile>`, never `refresh-<profile>`

#### Scenario: Rotation failure alone never fakes a sign-out

- **WHEN** L1 declines without a mint, L3 times out with `{ rotated: false }`, and the classifier then reports `phantom`
- **THEN** recovery resolves with the re-armed session and no error (phantom is authenticated)

#### Scenario: Only a dead verdict is fatal

- **WHEN** L1 and L3 both decline and the classifier reports `dead`
- **THEN** exactly one refresh attempt per rung occurred and the operation rejects with `AuthenticationError` carrying `sessionState: "dead"` and the classifier-gated signed-out message pointing at `gemiterm auth`

#### Scenario: Unreachable classifier never claims a sign-out

- **WHEN** the classifier throws during the verdict rung
- **THEN** the operation rejects with the generic `Session refresh failed ...` wrap (the underlying cause named), never a signed-out claim

#### Scenario: In-flight rotation satisfies recovery without a browser

- **WHEN** `recover(profile)` runs while `rotationInFlight(profile)` is true and the detached rotation lands during the bounded wait
- **THEN** recovery resolves the re-armed session, and no recovery browser session is opened

### Requirement: Session keepalive rotates PSIDTS on an interval

The auth module MUST provide a session-keepalive loop for the active profile that, while running, triggers a PSIDTS rotation attempt every 10 minutes (600 s), CAS persistence unchanged. Every due tick MUST attempt the L1 HTTP `RotateCookies` rung first; the L3 headless browser rotation MUST run only when the L1 outcome is browser-worthy (the shared `browserFallbackWorthy` set), with the tick's last-observed baseline as the browser baseline — routine staleness never opens a browser. An L1 mint MUST update the loop's baseline from the minted rows (store re-read fallback) and record the shared rotation floor. A 60-second in-process floor MUST suppress any second rotation within the same window (including one initiated manually through the facade's `refresh`). Each tick MUST first compare the on-disk `__Secure-1PSIDTS` against the loop's last-observed baseline and skip entirely when the value is already current; a rotation MUST only run when genuinely due. A failed tick (L1 declined, browser unavailable, timeout, or `rotated: false`) MUST log without prompting or throwing into any active session and MUST reschedule; a rotation outcome MUST never be read as a session verdict.

#### Scenario: Current PSIDTS skips rotation entirely

- **WHEN** a keepalive tick runs and the on-disk `__Secure-1PSIDTS` matches the loop's last-observed baseline with a successful rotation younger than the interval
- **THEN** no L1 POST and no browser session fire and no write occurs

#### Scenario: A due tick prefers L1 and skips the browser on a mint

- **WHEN** a tick finds the baseline older than the interval and the L1 POST mints a fresh routable PSIDTS
- **THEN** the L1 POST runs exactly once, the minted rows persist through the CAS store, the baseline updates from the mint, and no browser session is opened

#### Scenario: The browser rung fires only on the failure set

- **WHEN** a due tick's L1 outcome is browser-worthy (for example withheld)
- **THEN** exactly one headless browser rotation runs with the tick's baseline and any rotated jar persists through the CAS store

#### Scenario: The 60-second floor prevents double rotation

- **WHEN** a scheduled rotation completes and a manual `refresh` is invoked 30 seconds later
- **THEN** the manual call is suppressed by the floor within the same process

#### Scenario: Failed tick never surfaces into the session

- **WHEN** a rotation tick fails or reports `rotated: false`
- **THEN** no error or prompt reaches the caller, a diagnostic is logged, and the next tick is scheduled

## ADDED Requirements

### Requirement: The cookie policy module is the single requirement authority

The `src/auth/cookie-policy.ts` module MUST be the single shared rule set for every cookie-requirement decision — validator tier-1 gate, login capture gate, `isActive` status reporting, recovery preconditions, and rotation eligibility. It MUST export the pure predicates `hasValidSecondaryBinding(names)`, `secondaryBindingIsLive(rows)`, `hasRequiredOsid(names, rows?)`, `missingRequiredCookies(names, rows?)`, and `rotateEligible(names)`; it MUST stay pure (no fs/path/os, no storage, no network) and MUST NOT filter jars — the exports are requirement predicates, and capture/persistence keep filtering by domain only. No consumer surface MAY re-implement a requirement decision locally; all of them MUST call the module so validator, capture gate, status, and recovery cannot drift apart. The OSID rule MUST be row/domain-aware whenever storage rows are available (name `OSID`, domain `gemini.google.com`; `__Secure-OSID` never substitutes), falling back to name-only presence when rows are unavailable.

#### Scenario: Every gate routes through the policy module

- **WHEN** `CookieValidator.validate`, the capture gate, `isActive`, and recovery compute their requirements for the same jar
- **THEN** each consumes `missingRequiredCookies` / `hasRequiredOsid` / `secondaryBindingIsLive` from `src/auth/cookie-policy.ts` (no duplicated requirement logic anywhere in `src/`)

#### Scenario: The module performs no jar filtering

- **WHEN** the policy functions run over any name set or row list
- **THEN** they return predicates only — nothing is written, read from disk, or removed from any jar

### Requirement: L1 HTTP RotateCookies rotation is best-effort and never a liveness oracle

The `src/auth/rotation-client.ts` module MUST provide `RotationClient.rotate(profile)`: a best-effort POST to `https://accounts.google.com/RotateCookies` with `Content-Type: application/json`, `Origin: https://accounts.google.com`, the shared browser UA, body exactly `[0,"-0000000000000000000"]` (the reference `[000,...]` sentinel is invalid JSON and now draws HTTP 400), a 15-second timeout, and redirects followed. The outbound Cookie header MUST be composed from the stored jar's rows that route to `accounts.google.com` and MUST strip host-scoped `OSID`/`__Secure-OSID` (they poison the call) — this strip is request-jar composition for this POST only and MUST NOT filter, rewrite, or otherwise touch the stored jar, which keeps every name (the domain-only rule). Before firing, the client MUST check `rotateEligible` (no POST when ineligible), a 60-second jar-mtime floor (a jar written within the floor skips — a rotation just landed), and a per-profile in-process claim so concurrent callers in one process share a single POST; cross-process coordination stays with the refresh-runner lock. The result taxonomy MUST be: HTTP 2xx with a minted gemini-routable unexpired `__Secure-1PSIDTS` => `{ rotated: true }` with the minted rows merged via `CookieStore` CAS on identity `(name, domain, path)` (only rows whose value actually changed are written; a no-change mint writes nothing); 2xx without one => `{ rotated: false, withheld: true }` — no heal, persists nothing, non-fatal; HTTP 401 => `{ rotated: false, definitive: true }` (DBSC-challenged — callers MUST NOT retry L1 and fall through to L3); HTTP 400 => no-heal with a distinct wire-drift warning; network error/timeout => a typed `RotationRequestError`, swallowed, never thrown at callers. The module MUST NOT perform any session-liveness assessment: no classifier calls, no signed-out semantics, no status-code verdicts about the session — liveness belongs exclusively to the session classifier (doc anti-pattern 3).

#### Scenario: A mint is detected and persisted via CAS

- **WHEN** the POST returns 2xx with `Set-Cookie` rows including a gemini-routable unexpired `__Secure-1PSIDTS`
- **THEN** the result is `{ rotated: true }` and the changed minted rows (PSIDTS + SIDCC family) are merged into the on-disk jar via CAS on `(name, domain, path)` without tombstoning sibling rows

#### Scenario: A withheld rotation persists nothing

- **WHEN** the POST returns 2xx without a minted gemini-routable `__Secure-1PSIDTS`
- **THEN** the result is `{ rotated: false, withheld: true }`, no jar write occurs, and no error surfaces

#### Scenario: The OSID strip is request-only

- **WHEN** the outbound header is composed from a stored jar holding `OSID`/`__Secure-OSID` @ `gemini.google.com`
- **THEN** the outbound header omits both host-scoped rows while the on-disk jar still contains every row unchanged

#### Scenario: Guards prevent wasted POSTs

- **WHEN** `rotate` is called for a jar written within the last 60 seconds, or a second time while a first POST is still in flight in the same process, or for a name set failing `rotateEligible`
- **THEN** no network request is made (the guard shapes resolve as no-rotation without firing)
