# Auth & cookie lifecycle — design notes and field findings

**Last Updated:** 2026-12-05

> **Status:** design notes and field findings for GemiTerm's auth stack, and the
> design target for the planned `CookieSession` deep-module replacement (see
> [§11](#11--relationship-to-current-code--openspec)). The empirical sections
> (§2.6, §3.3, §4.3, §5, §6) are **[VALIDATED]** by the 2026-08-15 ablation
> study — raw-wire probing with zero gemiterm auth code, 3× deterministic
> replication ([docs/cookie-ablation-findings.md](cookie-ablation-findings.md)) —
> and re-validated live 2026-12-05 after Google's 2026-11-20 auth change
> (§2.1 update, §3.3 update, §4.1, §5.1, §5.3 update; the 2026-08-15 records
> stay as dated history). The post-Nov gating rule's executable authority is
> `src/auth/cookie-policy.ts` ([§8](#8--validation-gating-and-the-status-probe-current)).
> Everything else is design intent; every ladder rung and mechanism is marked
> **[CURRENT]** / **[PLANNED]** / **[FUTURE]**. Structurally modeled on
> [teng-lin/notebooklm-py — auth-cookie-lifecycle.md](https://github.com/teng-lin/notebooklm-py/blob/main/docs/auth-cookie-lifecycle.md);
> notebooklm facts are cited as theirs, not ours.
>
> Companion documents:
> [docs/cookie-ablation-findings.md](cookie-ablation-findings.md) — the empirical
> study this doc embeds and must not contradict;
> [docs/archive/phantom-bug-synthesis.md](archive/phantom-bug-synthesis.md) — the write-once bug
> ledger (condensed into [Appendix A1](#a1--bug-history-the-phantom-saga-v240--v27x));
> [docs/PLAYWRIGHT_CLI_API.md](PLAYWRIGHT_CLI_API.md) — browser command
> reference for the L3 flow.

## TL;DR

Gemini's web app has no public OAuth surface for what GemiTerm does. The CLI
authenticates by carrying Google session cookies (`SID`, `__Secure-1PSID`,
`__Secure-1PSIDTS`, and ~37 friends in a live jar) obtained from a real browser
sign-in on a persistent Chromium profile, replayed through
`gemini-web-sdk@3.0.0` (axios; wire unchanged since the 2.2.0 ablation build).
Two clocks govern validity:

- **`__Secure-1PSIDTS` has a recommended rotation cadence of ~600 s**
  (self-reported by Google as `["identity.hfcr",600]` in the `RotateCookies`
  response). That is a hint, not a hard TTL — but once a newer value has been
  issued elsewhere (or the session simply idles past the server's patience),
  the **superseded** value is rejected. The cookie's local `expires` attribute
  (365 days out) is meaningless: a jar that looks a year fresh can already be
  dead.
- **`SID` / `__Secure-1PSID` and the rest of the `*SID` family** have long
  server-side lifetimes (months) and are not the failure point.

**The phantom-auth bug that GemiTerm has carried since v2.4.0 is this decay,
not a capture defect.** Sessions idle for ~1–2 h decay into PHANTOM (init
works, `listChats` returns 0), later into DEAD (init serves signed-out HTML).
Root cause proven 2026-08-15: **server-side `__Secure-1PSIDTS` supersession
under zero rotation.** The historical trimmed 4-cookie jar — long blamed —
works fine when fresh. The 2026-08-15 ablation also proved, on that study's
account (`dhb-zeek`):

1. **`__Secure-1PSIDTS` was the only individually-required cookie** for the init
   GET and the `MaZiqc` listChats RPC. Dropping any other single cookie (22
   drop-1 variants, including `SID` and `__Secure-1PSID`) leaves full function.
   *(2026-08-15 record — superseded by Google's 2026-11-20 change, update
   below.)*
2. **HTTP `RotateCookies` did not mint `__Secure-1PSIDTS` on the ablation
   account** (4/4 attempts: fresh, stale, sentinel-stripped, live). The
   endpoint works (200, `hfcr=600`, SIDCC-family minted) but withheld the one
   cookie that matters. Matches notebooklm's "silent failure" canary.
   *(Account-dependent: the same POST minted a full PSIDTS set on profile
   `evs-diegohb`, 2026-12-05 — §5.3 update.)*
3. **A page load on the persistent Chromium profile rotates PSIDTS via
   Google's own page JS and resurrected a 9-hour DEAD session** — validated
   end-to-end.

**Update — Google's 2026-11-20 change (live-ablated 2026-12-05 on profile
`evs-diegohb`; §2.1, §3.3):** gemini.google.com now **requires host-only
`OSID`** (name `OSID`, domain `gemini.google.com`) — an OSID-less jar gets
302'd to `accounts.google.com/ServiceLogin`. `__Secure-OSID` is optional and
does not substitute. Conversely, `__Secure-1PSIDTS` is **optional while the
secondary binding** (`OSID`, or `APISID`+`SAPISID` together with bare `LSID`)
**is complete and unexpired** — a jar with zero PSIDTS rows still probes 200
with `SNlM0e`. The recovery ladder and the validation gate now implement this
rule (`src/auth/cookie-policy.ts`, [§8](#8--validation-gating-and-the-status-probe-current)).

The recovery ladder runs cheapest-to-heaviest — L1 HTTP `RotateCookies` POST
**[CURRENT — first rung at every trigger site]**, L2 background keepalive
**[PLANNED]**, L3 browser-backed refresh **[VALIDATED — fallback behind L1,
still the resurrect engine]**, L4 master-token re-mint **[FUTURE]**, L5
`GEMITERM_REFRESH_CMD` external hook **[PLANNED]**, L6 manual `gemiterm login`
**[CURRENT]**, L7 OS-scheduled refresh **[PLANNED]** (detail in
[§4](#4--the-recovery-ladder)). Validation follows the post-Nov policy rule
([§8](#8--validation-gating-and-the-status-probe-current)): tier-1 raise on
missing `__Secure-1PSID` / `SID` / host-only `OSID`, and on missing-or-unroutable
`__Secure-1PSIDTS` **only while the secondary binding is not live**; the SDK
wire surface is the full routable cookie header; capture is always the full
jar — capture policy is never informed by the ablation.

---

## Available auth methods

The ways a GemiTerm profile can hold credentials, by deployment shape:

| Method | Command / env | Status | Best for | Survives cookie expiry unattended? | Setup cost |
|---|---|---|---|---|---|
| **(a) Interactive login** | `gemiterm login` / `gemiterm auth` (headed Playwright Google sign-in into the profile's persistent Chromium user-data dir) | **[CURRENT]** | Desktop / interactive use | No — decay arrives in hours; L3 recovery is the planned remedy | Low (one browser sign-in) |
| **(b) Browser-cookie reuse** | none today | Not built; Chrome path ruled out ([A3](#a3--ruled-out-experiments)) | Reusing a browser you already sign into | Only while the source session stays alive | Low if ever built (Firefox only) |
| **(c) Master token** | `gemiterm login --master-token` (L4) | **[FUTURE]** | Servers / CI / unattended | **Yes** — re-mints web cookies, no browser, survives password changes | Medium (one bootstrap sign-in; ship `master_token.json`) |
| **(d) External refresh hook** | `GEMITERM_REFRESH_CMD=<command>` (L5) | **[PLANNED]** | Custom recovery (CookieCloud pull, browser re-extract) layered on any of the above | Depends on the script | Medium (write + secure a script) |
| **(e) Scheduled refresh** | `gemiterm auth refresh` via Task Scheduler / systemd / cron (L7) | **[PLANNED]** | Idle profiles between CLI runs | Prevents decay rather than reviving | Low (one schedule entry) |

Note (c) is the eventual recommended default for long-lived headless use — the
only method that survives full cookie expiry with no browser at refresh time.
It is deliberately **out of scope for v1** of the auth replacement
([§11](#11--relationship-to-current-code--openspec)) but fully specified in
[§4.4](#44-l4--master-token-re-mint-future) so a future agent can build it
without re-deriving the design.

## Recommended setup

### Interactive desktop user

Just `gemiterm login`. The headed Playwright flow handles sign-in on the
persistent profile. Sessions still decay after hours idle; the planned design
recovers them automatically via L3 (phantom detected → page load → gated save)
instead of prompting for re-auth.

### Automation against a workstation profile

Schedule L7 once it ships: `gemiterm auth refresh` every 15–20 min on an
off-minute (e.g. `7,27,47 * * * *`). Each run is one L3 page load plus a gated
save. Cheaper and more robust than a resident daemon.

### Headless server / CI (future)

Adopt L4 master token once built — see [§4.4](#44-l4--master-token-re-mint-future).
Until then, GemiTerm is not recommended for unattended servers: the only proven
refresh engine needs the persistent browser profile, and the only HTTP engine
withholds PSIDTS on the tested account.

---

## 1 · Problem statement

GemiTerm automates the Gemini web app through its internal `batchexecute` RPC
surface (`gemini-web-sdk@3.0.0`, axios transport; wire unchanged since the
2.2.0 ablation build). No API key, no OAuth scope,
no service-account path. Every project that automates gemini.google.com does
so with **scraped session cookies** from a logged-in browser.

Profiles live at `%APPDATA%\gemiterm\profiles\<name>\` (or
`GEMITERM_CONFIG_DIR\profiles\...` on override). Each profile dir is
**dual-state**:

- `storage_state.json` — the Playwright StorageState export the CLI loads into
  the SDK on every invocation;
- after a headed login, a **full Chromium user-data dir** (`Default/Network/Cookies`,
  `Local State`, caches) — the browser's own live database.

The dual state matters: the browser DB can hold a live session long after the
exported snapshot has decayed, because Google's page JavaScript keeps rotating
the DB's cookies whenever a page loads. That asymmetry is exactly what the L3
recovery engine exploits ([§4.3](#43-l3--browser-backed-refresh-from-the-persistent-profile-validated--primary-engine)).

The design question this doc answers: **what keeps the profile's session valid
between user-driven re-authentications, and how does the CLI detect and recover
decay?** The naïve "cookies have expiry timestamps; trust them" answer is wrong
twice over — the decisive cookie's server-side validity is not encoded in its
`Expires` attribute, and the current v2.x code never rotates `__Secure-1PSIDTS`
at all (the SDK's passive Set-Cookie merging cannot fire once requests start
failing). The observed consequence, since v2.4.0: sessions work at login,
return 0 chats after ~1–2 h idle (PHANTOM), and serve signed-out HTML by ~9 h
(DEAD).

---

## 2 · Background: Gemini web session auth, rotation, and DBSC

### 2.1 The cookie taxonomy (a 41-cookie live jar)

A logged-in Chromium profile on gemini.google.com carries ~41 cookies. Naming
conventions are Google-standard: `__Secure-` requires the `Secure` attribute;
`__Host-` additionally pins `Path=/` and exact-host (no `Domain=`); `1P`/`3P`
are first-party vs third-party context variants that rotate independently —
Gemini's jar carries both, on `.google.com` and `.youtube.com`.

Grouped by family:

| Family | Members (observed) | Role | Rotation / lifetime |
|---|---|---|---|
| `*SID` — identity | `SID`, `HSID`, `SSID`, `APISID`, `SAPISID` | Who you are; slow to change | Months → ~1 year |
| `*SIDTS` — freshness | `__Secure-1PSIDTS`, `__Secure-3PSIDTS` | "You are using the session right now" | **~600 s recommended cadence** (`identity.hfcr` self-report) |
| `*SIDCC` — continuity | `SIDCC`, `__Secure-1PSIDCC`, `__Secure-3PSIDCC` | Per-request session-continuity check | ~5 min sliding; **not load-bearing** (validated: droppable) |
| `*PSIDRTS` | `__Secure-1PSIDRTS`, `__Secure-3PSIDRTS` | **Gemini-specific; absent from notebooklm's taxonomy; purpose unverified** | Unknown |
| `*PAPISID` | `__Secure-1PAPISID`, `__Secure-3PAPISID` | Companion to APISID family | Unknown |
| Identity-service | `LSID`, `__Host-1PLSID`, `__Host-3PLSID`, `__Host-GAPS` | `accounts.google.com` cookies; `__Host-GAPS` is anti-takeover binding | Long-lived |
| Misc | `NID`, `OTZ`, `COMPASS`, `SMSV`, `ACCOUNT_CHOOSER`, `_ga*` | Ambient / analytics / chooser state | Varies |

**No `OSID` in Gemini's jar** *(2026-08-15 record — superseded 2026-11-20,
see the update below)*. Notebooklm's tier-2 secondary binding anchors
on `OSID` (their §3.3); Gemini's equivalent branch, if any, runs through the
`APISID`+`SAPISID`+`LSID` triple — but note the ablation
([§3.3](#33-empirical-cookie-requirements-validated-2026-08-15--updated-2026-12-05)) found even
that triple is not required for the surfaces tested. Different app, different
accept-rule.

**Update 2026-11-20 / 2026-12-05 — host-only `OSID` is now REQUIRED.**
Google's 2026-11-20 change made `gemini.google.com` reject OSID-less jars: the
init GET answers **302 → `accounts.google.com/ServiceLogin`**. Post-change
live jars carry BOTH `OSID` and `__Secure-OSID`, host-scoped to
`gemini.google.com`; the 2026-12-05 live ablation
([§3.3 update](#33-empirical-cookie-requirements-validated-2026-08-15--updated-2026-12-05))
pinned the exact requirement: **bare host-only `OSID` — name `OSID`, domain
`gemini.google.com` — is required; `__Secure-OSID` is optional and does not
substitute.** Ecosystem-confirmed (gemini2api ≥ 1.6.53, gemini-web2api-go
≥ 4.31.1). gemiterm enforces the row/domain rule in tier-1 validation via
`src/auth/cookie-policy.ts:hasRequiredOsid` ([§8](#8--validation-gating-and-the-status-probe-current)).
The table above describes the pre-change jar; the live post-change jar
(2026-12-05: 41 cookies, `evs-diegohb`) adds the host-only OSID pair on top of
the same families.

### 2.2 How rotation works (and why the SDK never does it)

"Rotation" means Google periodically issues a new `__Secure-1PSIDTS` value via
`Set-Cookie`, and the client is expected to overwrite its stored copy. If the
client falls behind, the server eventually stops accepting the old value: first
the RPC layer loses authorization (PHANTOM), then the init surface stops
issuing tokens (DEAD). Rotation is **server-driven** — the client only chooses
when to poke an identity-surface endpoint.

Three facts drive the whole design:

1. **Pure RPC traffic against `gemini.google.com` does not trigger rotation.**
   `batchexecute` accepts existing cookies but mints nothing. Google rotates
   `*PSIDTS` only when something talks to the identity surface:
   `accounts.google.com` (the `RotateCookies` POST), or the app homepage's own
   page JavaScript (a real page load). A client that only calls batchexecute
   silently drifts past the rotation window — exactly GemiTerm's failure mode.
2. **`gemini-web-sdk@3.0.0` does no rotation of any kind.** It passively
   merges `Set-Cookie` responses after each call. (Through 2.2.0 it built its
   jar from ONLY `secure_1psid` + optional `secure_1psidts`; 3.0.0 adds the
   typed `cookies` constructor option for the full map — GemiTerm passes the
   gemini-routable row set there, see the changelog entry for issue #50. The
   wire is the same full-cookie `Cookie` header as the post-Nov fix.)
   The SDK never mints or rotates cookies; nothing proactive exists.
   Passive merging cannot fire once requests start failing — decay is
   irreversible from inside the SDK.
3. **The browser DB keeps rotating after the export stops.** Any page load on
   the persistent profile runs Google's page JS, which rotates PSIDTS in the
   DB even when the exported `storage_state.json` is long dead. This is the L3
   primitive.

### 2.3 Device-Bound Session Credentials (DBSC)

DBSC is Google's counter to infostealer cookie theft: bind the session to a
non-extractable key in tamper-resistant hardware; the enforcing endpoint
(`accounts.google.com/RotateBoundCookies`) requires a signed server nonce per
rotation, so a stolen jar cannot renew itself. The [W3C
spec](https://w3c.github.io/webappsec-dbsc/) is built around browser+TPM
attestation — no HTTP client can implement it. Current enforcement targets
Chrome itself; the unsigned `RotateCookies` endpoint remains reachable, and
our field finding ([§5.3](#53-field-finding-psidts-withheld-44-attempts)) —
200 + SIDCC mint + PSIDTS withheld — matches notebooklm's canary for
DBSC-transition behavior on exactly this primitive. If enforcement extends
further, the escape is the L3 browser path (or its CDP-attach variant), which
runs Google's own JS in a real Chromium.

### 2.4 The dual-state profile

The persistence design must respect that the profile dir holds two sources of
truth: the exported `storage_state.json` (what the CLI loads) and the Chromium
user-data dir (what the browser maintains). They diverge by design — the DB is
fresher whenever any page has loaded since the last export. Rules:

- The exported snapshot is the CLI's credential; the DB is the recovery
  reservoir.
- Never write to the DB by hand; refresh it only by loading pages (Google's JS
  owns it).
- Export (L3's `state-save`) only from a confirmed-authed page state — see the
  anti-pattern in [§4.3](#43-l3--browser-backed-refresh-from-the-persistent-profile-validated--primary-engine).

### 2.5 Four timers people confuse

| Timer | Magnitude | Lives in | Meaning |
|---|---|---|---|
| `*PSIDTS` rotation cadence | ~600 s | Google's identity surface | Recommended active-client refresh interval, self-reported as `["identity.hfcr",600]` in the `RotateCookies` body. Re-measured 2026-08-15 on our account: still 600. |
| `*PSIDTS` supersede grace | **short, server-side, not ours to set** | Google's identity surface | How long a superseded value keeps working. Undocumented. The local `expires` attribute is meaningless — a 365-day-stamped PSIDTS can already be rejected. |
| `*SIDCC` sliding window | ~5 min | Google's RPC surface | Different family; rotates nearly every request; validated not load-bearing. |
| Client-side rotation throttle | 60 s | Planned L1 guard | Don't fire two `RotateCookies` POSTs within a minute (429 avoidance). Unrelated to how often Google requires rotation. **[PLANNED]** |

> **Supersede warning.** Any other active client on the same account — a
> browser tab left open, a second machine, a sibling CI job — supersedes your
> PSIDTS within ~10 minutes at the 600 s cadence; the grace period then
> decides how long your copy limps on. A cookie snapshot is not a durable
> credential, and no client-side signal predicts its death. Our own dormancy
> datapoint: a byte-unchanged jar probed DEAD after 9.1 h idle with zero
> rotation.

### 2.6 The session state model **[VALIDATED]**

| State | Init GET (`/app`) | listChats (`MaZiqc`) | Meaning |
|---|---|---|---|
| `LIVE` | tokens present | ≥ 1 chat | Healthy |
| `PHANTOM` | tokens present | 0 chats | Transient decay stage (~1–2 h idle observed historically; the RPC layer lost authorization before the init surface stopped issuing tokens). No local signal predicts it. |
| `DEAD` | 200 with signed-out HTML — **no `SNlM0e`/`cfb2h`/`FdrFJe`/`TuX5cc` tokens, and possibly no redirect at all** (Gemini serves 200, unlike the classic 302-to-signin) | RPC 401/403 class | Full server-side death |

Detection predicate **[PLANNED, response layer]**: after `listChats` returns
0, re-derive the init tokens — tokens present ⇒ phantom, tokens absent ⇒ dead.
The `gemiterm status` probe is the same classifier exposed read-only with no
side effects (mirror of notebooklm's `auth check --test --passive`). Reactive
only: nothing local predicts decay, so preemptive probing is wasted traffic
and — per the ledger — actively harmful when its verdict triggers destructive
recovery (A1, A2.3).

---

## 3 · Threat model

### 3.1 What kills a session in practice

In rough order of likelihood for GemiTerm:

1. **`*PSIDTS` supersession under zero rotation.** Nothing rotates the cookie;
   the server withdraws authorization (PHANTOM), then the session (DEAD).
   **The dominant failure mode — validated as the phantom-bug root cause.**
2. **Other-client supersession.** A browser tab on the same account rotates
   the session out from under the CLI within ~10 min.
3. **Risk-scored revalidation.** New IP, no fingerprint, odd cadence — forces
   full re-auth unpredictably.
4. **Password change or manual sign-out** — invalidates everything instantly.
5. **Workspace policy timeouts / DBSC enforcement** (emerging; untested on
   Workspace accounts — our study is non-Workspace).

### 3.2 Internal persistence hazards (ours)

A separate failure class is easy to misattribute to Google: the CLI corrupting
its own cookie state. GemiTerm's ledger contains **three capture/persistence
path bugs of one pattern** — a name-subset filter correct for one purpose and
silently wrong for another (A1 has the full history). The planned persistence
design ([§7](#7--persistence-design-planned)) bans name-based filtering
outright and adopts notebooklm's resolved hazard set: snapshot/delta CAS
saves, `(name, domain, path)` identity, atomic writes, cross-process locking.
Their #361 ("stale in-memory clobbers fresh disk") is in the same SDK family
as ours and is the reason CAS is non-negotiable.

### 3.3 Empirical cookie requirements **[VALIDATED 2026-08-15 · UPDATED 2026-12-05]**

Which cookies does Google *actually* require? This backs the validation gate
([§8](#8--validation-gating-and-the-status-probe-current)).

**Method.** A raw-`fetch` harness (Bun, Windows) replicating the
`gemini-web-sdk@2.2.0` wire (the ablation build; the 3.0.0 wire is unchanged) —
verified by live probing, not by trusting the SDK. Cookie selection implemented RFC 6265 domain/path/expiry rules
independently; jars in-memory only; nothing persisted; no cookie values
logged; 4 s pacing between probes; 3× replication of the stress matrix. Zero
gemiterm auth code involved. Environment: account `dhb-zeek` (personal,
non-Workspace), residential IP, 2026-08-15. Exact wire details in
[§6](#6--the-gemini-wire-protocol-reproduction-harness) — the harness is
reproducible from this doc alone.

**Verdict tables** (full data: [docs/cookie-ablation-findings.md](cookie-ablation-findings.md)).

Prototype 1 — full-jar ablation, fresh session, 31 variants:

| Variant | Result |
|---|---|
| baseline (41 cookies) | OK · 14 chats |
| drop-1 × 22 (every auth cookie incl. `SID`, `__Secure-1PSID`, `HSID`, `SSID`, `APISID`, `SAPISID`, `SIDCC`, `NID`, `LSID`, `__Host-1PLSID`, `__Secure-3PSID`, PSIDRTS, PAPISID, GAPS, OTZ) | **OK · 14 chats — every one** |
| drop-1 `__Secure-1PSIDTS` | **DEAD-INIT** (200, no tokens, no redirect) |
| drop-2 `__Secure-1PSIDTS`+`SID` / +`APISID` | DEAD-INIT |
| drop-2 `SID`+`APISID` · drop-3 `APISID`+`SAPISID`+`LSID` (entire companion branch removed) | OK · 14 chats |
| sdk-minimal (`__Secure-1PSID`+`__Secure-1PSIDTS` only) | OK · 14 chats |
| historical trimmed 4-cookie jar (PSID+PSIDTS on `.google.com`/`.youtube.com`) | **OK · 14 chats when fresh** |

Prototype 2 — dormancy, rotate-recovery, L3, stress (3× reps, deterministic):

| Observation | Result |
|---|---|
| 9.1 h idle, zero rotation, byte-unchanged jar | probed **DEAD-INIT** |
| L1 `RotateCookies` on the dead session (2 variants, exact notebooklm wire) | 200 · `hfcr=600` · SIDCC-family minted · **PSIDTS withheld** · init still dead |
| L3 page load on the persistent profile + `state-save` | PSIDTS rotated to a new value · probe **LIVE · 14 chats** · CLI on the restored jar: 14 chats |
| L1 `RotateCookies` on the LIVE (L3-recovered) session | 200 · SIDCC minted · PSIDTS still withheld · **session unharmed** (post-rotate probe OK) |
| Stress matrix: baseline / drop `SID` / drop `__Secure-1PSID` / drop `APISID`+`SAPISID`(+`LSID`) / sdk-minimal | OK × 3/3 each |
| Stress matrix: drop `__Secure-1PSIDTS` | **DEAD-INIT × 3/3** |

**The accept-rule model for Gemini** *(2026-08-15 record, account `dhb-zeek`
— superseded by Google's 2026-11-20 change; kept as the dated history of the
pre-change world, see the update below)*. For the init GET + `MaZiqc`
listChats pair, on this account:

1. `__Secure-1PSIDTS` valid and fresh ⇒ accepted. It is the **only
   individually-required cookie**.
2. Everything else — including `SID` and `__Secure-1PSID` — is individually
   droppable with full function (Google re-issues mid-call). `APISID`+
   `SAPISID`+`LSID` all removed together: still OK. This is **weaker** than
   notebooklm's rule (their homepage GET requires `SID` + a secondary
   binding); both findings can be true — different app, different accept-rule,
   and both are model fits, not confirmed server mechanisms.
3. Sufficiency is about *shape*; failure is about *freshness*. The dormant
   profile failed not because its jar was malformed but because its PSIDTS was
   superseded server-side. Identical shape + fresh PSIDTS (post-L3) works.

**Update — 2026-12-05 live ablation, post-2026-11-20 (account `evs-diegohb`,
personal, non-Workspace, residential IP; research notes 2026-12-05 §2/§3).
Google's 2026-11-20 change rewrote the accept rule.** Raw-`fetch` probes
against `gemini.google.com/app` on the live jar, method as above:

| # | Jar shape (cookies sent to gemini.google.com/app) | Result |
|---|---|---|
| 1 | full jar | HTTP 200, `SNlM0e` PRESENT (session ALIVE) |
| 2 | minus `__Secure-1PSIDTS` + `__Secure-3PSIDTS` (`.google.com`) | HTTP 200, `SNlM0e` PRESENT — **PSIDTS not required while the secondary binding is live** |
| 3 | minus `OSID` + `__Secure-OSID` | HTTP **302 → `accounts.google.com/ServiceLogin`** — OSID required |
| 4 | minus PSIDTS, `OSID`, `__Secure-OSID` | HTTP 302 |
| 5 | minus `__Secure-OSID` only (keep `OSID`) | HTTP 200, `SNlM0e` PRESENT — **`__Secure-OSID` optional** |
| 6 | minus `OSID` only (keep `__Secure-OSID`) | HTTP 302 — **bare host-only `OSID` (domain `gemini.google.com`) is the required cookie** |
| 7 | `RotateCookies` POST `[0,…]` (research notes §3) | 200; `Set-Cookie` mints `__Secure-1PSIDTS`, `__Secure-3PSIDTS`, `SIDCC`, `__Secure-1PSIDCC`, `__Secure-3PSIDCC` (all `.google.com`); merged jar still probes 200 + `SNlM0e` |

**The accept-rule model, post-2026-11-20.** For the init GET + `MaZiqc`
pair, on this account:

1. **Tier 1 — always required:** `SID`, `__Secure-1PSID`, and host-only
   `OSID` @ `gemini.google.com` (`__Secure-OSID` does not substitute).
2. **`__Secure-1PSIDTS` is conditional:** required only while the secondary
   binding is incomplete or expired. Binding complete = `OSID` present, OR
   `APISID`+`SAPISID` together with bare `LSID` (the pair alone fails,
   notebooklm-py #1977); *live* = the binding rows are unexpired, expiry read
   the way the loader reads it (epoch seconds; `<=0`/absent = session cookie =
   live; malformed = the row does not count). Probe 2 — 200 + `SNlM0e` with
   ZERO PSIDTS rows — is the direct evidence.
3. Both models are records of different worlds: the 2026-08-15 account
   accepted a fresh-PSIDTS-only jar and had no `OSID` at all; the
   2026-11-20 surface rejects OSID-less jars outright. The model above is
   the pre-change record — do not read it as the current rule.

**Why gemiterm's LOCAL tier-1 gate now requires `OSID` (and conditionally
PSIDTS):** the app host 302s an OSID-less jar to ServiceLogin, so the session
classifier (init GET + listChats, §2.6) would classify it `dead` anyway — the
local gate does not change the verdict, it fails earlier with a message that
names the missing cookie and the remedy (`gemiterm auth`). The PSIDTS waiver
is the same shape: a binding-live jar without PSIDTS probes fine (row 2), so
the validator no longer demands PSIDTS presence or routability while the
binding is live. This is local-operability gating aligned with the observed
server rule — not a new claim about a server mechanism. The executable
authority for the rule is `src/auth/cookie-policy.ts`
([§8](#8--validation-gating-and-the-status-probe-current)).

**Caveats (stated honestly).** Single account per study (`dhb-zeek` 2026-08-15;
`evs-diegohb` 2026-12-05), non-Workspace, residential IP, one day each. The
2026-08-15 study ablated only init + `MaZiqc` — **`StreamGenerate` (send) and
`hNvQHb` (readChat) were NOT ablated; companions may matter there.** The
2026-12-05 update probed only the init GET — its row-2 PSIDTS waiver is not
yet replicated against `MaZiqc`, let alone the un-ablated surfaces.
Notebooklm's own standard is two-account replication; ours is pending. The
freshness clock (§2.5) applies on top of any accept-rule.

**Consequence — capture policy is NEVER informed by the ablation.** Full-jar
capture with a domain-policy filter, always. Partial extraction is
notebooklm's #1 documented cause of "auth expires immediately", and our three
ledger bugs were all partial-capture variants. The ablation informs
*validation gating* only (§8).

---

## 4 · The recovery ladder

Escalation, cheapest first. Each layer is a fallback for the one below it.

| Rung | Mechanism | Browser? | Status | Revives a decayed session? |
|---|---|:-:|---|---|
| **L1** | Per-invocation HTTP `RotateCookies` POST | No | **[CURRENT — first rung everywhere (T5 recovery, T7 runner/keepalive/manual refresh, tickets #43/#45)]** | Yes on accounts that mint — PSIDTS+SIDCC mint live-validated 2026-12-05 (§5.3 update); withheld on the 2026-08-15 account. Either way non-fatal |
| **L2** | Background keepalive | No | **[PLANNED]** | No — same engine as L1 |
| **L3** | Browser-backed refresh from persistent profile | Yes (headless page load) | **[VALIDATED] — fallback rung behind L1 (T7, ticket #45); still the resurrect engine** | **Yes — resurrected a 9 h DEAD session** |
| **L4** | Master-token re-mint | No | **[FUTURE]** | Yes, by design (not built) |
| **L5** | `GEMITERM_REFRESH_CMD` external hook | Depends | **[PLANNED]** | Depends on the script |
| **L6** | Manual `gemiterm login` | Yes (headed) | **[CURRENT]** | Yes (human-driven) |
| **L7** | OS-scheduled `gemiterm auth refresh` | Yes (L3 inside) | **[PLANNED]** | Prevents decay rather than reviving |

**Terminal verdict rung (T5, ticket #43).** The ladder's implemented order at
every trigger site is: await any in-flight rotation → L1 → L3 → **verdict**.
After L1 and L3 both decline, the session classifier (init GET + listChats,
§2.6) delivers the verdict: `live` or `phantom` ⇒ recovery succeeds from the
stored jar; `dead` ⇒ fatal `AuthenticationError`. The signed-out verdict is
**classifier-gated** — rotation failure alone can never produce it
(anti-pattern 3).

### 4.1 L1 — HTTP `RotateCookies` POST **[CURRENT — first rung at every trigger site (T5 recovery; T7 runner/keepalive/manual refresh, tickets #43/#45)]**

Fires once per CLI invocation, best-effort, before the first RPC. Wire in
[§5](#5--the-rotatecookies-primitive). Guards:

- **Never a validity signal.** Both historical misdesigns are banned: a
  200-with-no-PSIDTS is *not* session death (it is the current steady state on
  our account), and a 401 is *not* API death (RotateCookies is an
  `accounts.google.com` endpoint with different session policies than the
  Gemini RPC surface — the ledger's 2026-08-09 entry documents a valid session
  killed by exactly this conflation).
- **60 s throttle keyed on actual POST time** (in-memory per-process, like the
  ledger's `a780788` fix — not disk mtime, which unrelated writes refresh).
  **[IMPLEMENTED 2026-12-05 (T4, ticket #42): keyed on the jar mtime instead**
  **— the keepalive/refresh cadence writes the jar, so a fresh mtime already**
  **means "a rotation just happened"; whether wired callers need the stricter**
  **POST-time key is left to T7/D1.]**
- **In-flight dedup** so concurrent callers share one POST.
- `GEMITERM_SKIP_ROTATE_COOKIES=1` opt-out.
- Cross-process lock added when L2 lands.

What it buys today (live-validated 2026-12-05 on profile `evs-diegohb`): a
**full mint** — `__Secure-1PSIDTS` + `__Secure-3PSIDTS` + the SIDCC family —
plus the `hfcr` readout and a harmless identity-surface poke. On the
2026-08-15 ablation account the identical POST withheld PSIDTS 4/4 (§5.3 and
its update): withholding is **account/session-dependent**, and both outcomes
are handled — a mint is merged via CAS, a withheld response is no-heal,
never-fatal, never a validity signal.

### 4.2 L2 — background keepalive **[PLANNED]**

REPL-scoped automatic keepalive plus `GEMITERM_KEEPALIVE=<sec>` env opt-in for
automation; 600 s default (matching `hfcr`), 60 s floor. Given the
PSIDTS-withholding finding, L2's HTTP pokes may only refresh SIDCC on affected
accounts — browser-backed refresh is the reliable engine; L2 remains cheap
insurance and keeps the identity surface warm. Re-evaluate if L1 mint
recovers (canary table, §9). **[2026-12-05: the mint recovered (§5.3 update)
— re-evaluation settled by T7: L1 is the first rung at every trigger site and
L3 the fallback (§4.1, §4.3), so a future L2 would ride the same L1-first
ordering; the rung stays [PLANNED].]**

### 4.3 L3 — browser-backed refresh from the persistent profile **[VALIDATED] — fallback engine (behind L1), still the resurrect path**

A page load on the persistent Chromium profile rotates PSIDTS via Google's
own page JS. Validated end-to-end (playwright-cli, daemon-based): it
resurrected a 9-hour DEAD session.

**Trigger demotion (T7, ticket #45, decision D1):** every rotation trigger
site (detached refresh-runner, keepalive tick, manual refresh, recovery
ladder) now attempts L1 first and reaches this rung ONLY when L1 was
ineligible / withheld / definitive-401 / failed. When L1 mints, L3 never
runs — only one side may rotate a session's PSIDTS (the browser's DBSC
rotation races ours otherwise, gemini2api doctrine). The rung's mechanics
below are unchanged; only its callers changed.

The flow, exactly as validated (see [docs/PLAYWRIGHT_CLI_API.md](PLAYWRIGHT_CLI_API.md)):

```bash
# 1. Open a headless page on the profile's ABSOLUTE user-data dir.
#    (--headed instead for interactive login, i.e. L6.)
bunx @playwright/cli -s=<session> open --browser=chromium --persistent \
  --profile=<ABS profileDir> https://gemini.google.com/app

# 2. Wait ~10-12 s for page JS to complete rotation.

# 3. Export the full Playwright StorageState.
bunx @playwright/cli -s=<session> state-save <file>

# 4. Close the session (graceful; the persistent profile persists on close).
bunx @playwright/cli -s=<session> close
```

Design notes:

- The profile dir doubles as the persistent user-data dir ⇒ **device
  continuity** ⇒ Google treats the refresh as a familiar device. This is the
  bot-detection shield at login time (notebooklm's rationale for persistent
  profiles, confirmed by our headed-login experience).
- **Triggers:** phantom detected at the response layer (§2.6); dead-session
  recovery; explicit `gemiterm auth refresh` (planned command, also the L7
  unit).
- **Outcomes:** SUCCESS (fresh PSIDTS; save gated as below) / FAILED (the
  profile's browser session is also dead ⇒ headed re-auth, L6).
- **Anti-pattern (adapted from notebooklm A4): NEVER `state-save`
  unconditionally after a page that redirected to an `accounts.google.com`
  sign-in.** The login page sets anonymous cookies (`NID`, `OTZ`, `__Host-GAPS`,
  …) and an unconditional save persists *only those*, destroying real auth
  cookies. Gate the save on confirmed-authed state — init tokens present in
  the HTML, or a successful listChats RPC — before writing.
- **Persistent-profile headless context caveats (notebooklm A3):** known
  Playwright bugs with long-lived `launch_persistent_context` (missing
  cookies, profile-DB corruption). We use **short-lived page loads per
  refresh**, not a resident daemon browser. CDP-attach to a real enrolled
  Chrome is the future escape hatch if DBSC extends to non-Chrome paths.

### 4.4 L4 — master-token re-mint **[FUTURE]**

Documented fully so a future agent can build it without re-derivation;
reference notebooklm [ADR-0023](https://github.com/teng-lin/notebooklm-py/blob/main/docs/adr/0023-master-token-headless-auth.md).
Not in v1 ([§11](#11--relationship-to-current-code--openspec)).

- **Credential.** A durable Google master token (`aas_et/…`), obtained once
  from a one-time `accounts.google.com/EmbeddedSetup` browser sign-in, stored
  as `master_token.json` mode 0600 beside `storage_state.json`. Per-install
  `android_id` (`secrets.token_hex(8)`-class random). It re-mints web cookies
  on demand via
  `perform_oauth → OAuthLogin?issueuberauth=1 → MergeSession`, and survives
  cookie expiry AND password changes until explicitly revoked.
- **PSIDTS interaction.** The mint yields `SID`+`APISID`+`SAPISID` but **not**
  `__Secure-1PSIDTS`; fire one best-effort `RotateCookies` POST after mint to
  top it up (and on accounts like ours, accept that it may be withheld — L3
  remains the fallback).
- **Security.** Full-account, infostealer-grade credential. Dedicated /
  throwaway account only; never logged or committed; single-consumer (N
  workers re-minting concurrently invalidate each other's `SID`); standing
  DBSC risk — re-mint is itself the mitigation while unsigned paths remain
  unenforced.
- **Recommended for future unattended/server use** once built.

### 4.5 L5 — external refresh hook **[PLANNED]**

`GEMITERM_REFRESH_CMD=<command>` fires on auth-expiry signals. Contract: the
command rewrites `storage_state.json` (or the profile state) and exits 0; the
CLI retries once. Scrub secret-bearing env from the child; serialize the
subprocess across processes (a per-path lock) so N gemiterm invocations don't
spawn N recovery commands. Orthogonal to L1–L4: those keep a live session
fresh; L5 is "we lost it anyway — run my script."

### 4.6 L6 — manual `gemiterm login` **[CURRENT]**

Headed browser sign-in on the persistent profile. The only fully-working
recovery in the shipped CLI today.

### 4.7 L7 — scheduled refresh **[PLANNED]**

`gemiterm auth refresh` as a one-shot (L3 page load + gated save) driven by
Task Scheduler (Windows) / systemd timer / launchd / cron. Cadence 15–20 min,
**off-minute** (e.g. `7,27,47 * * * *`) to avoid fleet collision. Keeps idle
profiles between CLI runs from ever decaying — a cheaper automation answer
than a daemon. Note the history: a background auth-daemon proposal exists in
OpenSpec (`auth-daemon`, commit `f747fc6`); **the ladder reframes it — L7
scheduling + L3 refresh is the chosen shape, not a resident OS service.** A
resident daemon multiplies failure modes ("daemon died", sleep/resume
lifecycle, autostart permissions) for a single-process CLI.

---

## 5 · The `RotateCookies` primitive

### 5.1 The endpoint

Wire live-validated 2026-12-05 on profile `evs-diegohb` (research notes §3),
superseding the byte-match from notebooklm's `_auth/mint_service.py` (itself
derived from HanaokaYuzu/Gemini-API) where they differ:

```
POST https://accounts.google.com/RotateCookies
Content-Type: application/json
Origin: https://accounts.google.com
User-Agent: <the shared BROWSER_USER_AGENT Chrome-family string (src/auth/auth-constants.ts), same as session-classifier.ts sends>

[0,"-0000000000000000000"]
```

- **Body: `[0,…]`, plain zero.** The reference repo's `[000,"-0000000000000000000"]`
  sentinel is invalid strict JSON (leading zero) and is now rejected with
  **HTTP 400** (moodRobotics/notebooklm-mcp-server#1, confirmed in
  production). `"-0000000000000000000"` still means "no prior
  `__Secure-1PSIDTS` — mint fresh from persistent identity alone."
- **Headers: those three.** `Content-Type` + `Origin` (original wire) plus a
  browser UA — live-validated 2026-12-05 with the classifier's Chrome-family
  UA string; a shared constant (`BROWSER_USER_AGENT`) keeps every probe
  surface on one UA.
- **Request-jar composition (2026-11-20 rule):** build the outbound Cookie
  header from the stored jar's rows that route to
  `accounts.google.com` (`.google.com` + `accounts.google.com` families:
  `SID`, `HSID`, `SSID`, `APISID`, `SAPISID`, `SIDCC`, `LSID`,
  `__Secure-1PSID`, `__Secure-1PSIDTS`, …) and **strip `OSID` and
  `__Secure-OSID`** — host-scoped to `gemini.google.com`, they poison the
  call (moodRobotics #1). This is request composition for THIS POST only,
  never a jar filter: the stored jar keeps every name (§7's domain-only
  rule; name filtering of stored jars stays banned). Implemented in
  `src/auth/rotation-client.ts` (ticket #42), pinned by
  `tests/auth-regression/invariant-rotation-client.test.ts`.
- 15 s timeout, redirects followed (`fetch` follows hops automatically; the
  validated mints land on the terminal 200's `Set-Cookie` headers).
- **Response classification (L1 contract, ticket #42):** HTTP 2xx + a minted
  gemini-routable unexpired `__Secure-1PSIDTS` ⇒ success, merge the minted
  PSIDTS+SIDCC-family rows back via CAS (§7 — a rotation supersedes the old
  PSIDTS server-side, so it must be persisted or the jar goes stale under
  its own rotation). 2xx **without** a routable mint ⇒ *withheld* — no heal,
  non-fatal, and never a validity signal (Appendix A3). **HTTP 401 ⇒
  *definitive*** (DBSC-challenged session — stop retrying L1, fall through
  to L3; the ledger's 2026-08-09 entry documents the killed-session cost of
  reading this as API death). HTTP 400 ⇒ withheld-equivalent no-heal plus a
  distinct wire-drift log. Network error/timeout ⇒ typed best-effort
  failure, never thrown at callers.

### 5.2 The successful response

```
HTTP/1.1 200 OK
Set-Cookie: SIDCC=<new>; Domain=.google.com; Secure
Set-Cookie: __Secure-1PSIDCC=<new>; …
Set-Cookie: __Secure-3PSIDCC=<new>; …
Set-Cookie: NID=<new>; …

)]}'\n[["identity.hfcr",600],["di",<counter>]]
```

`)]}'` is Google's anti-XSSI prefix. `["identity.hfcr",600]` declares the
recommended rotation cadence in seconds (`hfcr` = high-frequency cookie
rotation); `["di",N]` is an opaque session counter that increments per call
(observed 14 → 15 across two probes).

### 5.3 Field finding: PSIDTS withheld (4/4 attempts)

**[VALIDATED]** On account `dhb-zeek`, 2026-08-15, across four attempts —
fresh session, stale session, sentinel-stripped (PSIDTS removed from the
outgoing jar), and live L3-recovered session — the endpoint returned **200
with `hfcr=600` and minted the SIDCC family (`NID`, `SIDCC`,
`__Secure-1/3PSIDCC`) but NEVER minted `__Secure-1PSIDTS`.**

This matches notebooklm's canary "Gemini-API's bare-sentinel rotation reported
decaying under DBSC" — the upstream warning for exactly this primitive.
Consequences (as drawn 2026-08-15):

- On that account, **HTTP rotation was a cheap best-effort supplement**
  (SIDCC refresh, `hfcr` readout) — **not a PSIDTS engine.**
- Harmlessness confirmed: the post-rotate probe on the live session stayed
  OK (14 chats).
- **Re-verify periodically.** If PSIDTS-mint returns, L1 gains primary-engine
  status and L3 becomes the fallback (canary table, §9).

**Update 2026-12-05 — the mint exists; withholding is account-dependent.**
On profile `evs-diegohb` (research notes 2026-12-05 §3) the identical POST —
same endpoint, `[0,…]` body, browser UA — returned **200 and minted
`__Secure-1PSIDTS`, `__Secure-3PSIDTS`, `SIDCC`, `__Secure-1PSIDCC`,
`__Secure-3PSIDCC`** (all `.google.com`), declared `hfcr=600`, and the merged
jar still probed live (200 + `SNlM0e`). Withholding is therefore
**account/session-dependent, not a property of the endpoint**: 4/4 withheld on
`dhb-zeek` (2026-08-15), minted on `evs-diegohb` (2026-12-05). Both records
stand. The re-verify canary above has fired: **L1 is the first rung at every
trigger site and L3 the fallback (§4, T7)** — and a withheld response remains
no-heal-but-never-fatal on accounts where it still happens. This section's
heading records the 2026-08-15 finding; §4.1 and §5.1 carry the current
contract.

### 5.4 Throttling and guards **[PLANNED]**

See L1 (§4.1): 60 s floor keyed on actual POST time, in-flight dedup, env
opt-out, cross-process lock when L2 lands. Hammering the endpoint triggers
429. Guards key on the canonical profile path so two spellings of one profile
collapse onto one throttle slot.

---

## 6 · The Gemini wire protocol (reproduction harness)

Everything here is **[VALIDATED]** byte-level: extracted from
`gemini-web-sdk@2.2.0` (the ablation build; the 3.0.0 wire is unchanged) and
confirmed by live probing. Another agent must be
able to rebuild the ablation harness from this section alone. No cookie values
anywhere — substitute `<value>`.

### 6.1 Init: the app GET

```
GET https://gemini.google.com/app
Content-Type: application/x-www-form-urlencoded;charset=utf-8
Origin: https://gemini.google.com
Referer: https://gemini.google.com/
Cookie: <full jar, RFC 6265-selected>
```

Use `redirect: manual` so a redirect-to-signin is also observable (Gemini
usually serves 200 signed-out HTML instead — catch both). The SDK warms up
with a cookieless `GET https://www.google.com` first and harvests `Set-Cookie`
(e.g. `NID`); the harness replicated this.

### 6.2 Token extraction regexes

Run against the init HTML:

```js
/"SNlM0e":\s*"(.*?)"/   // at-token (RPC authorization)
/"cfb2h":\s*"(.*?)"/    // build label → bl= query param
/"FdrFJe":\s*"(.*?)"/   // f.sid
/"TuX5cc":\s*"(.*?)"/   // hl (language)
```

All-null ⇒ signed out ⇒ DEAD. Tokens present ⇒ proceed.

### 6.3 listChats: the `MaZiqc` batchexecute RPC

```
POST https://gemini.google.com/_/BardChatUi/data/batchexecute?rpcids=MaZiqc&hl=en&_reqid=<5-digit>&rt=c&source-path=%2Fapp&bl=<cfb2h>&f.sid=<FdrFJe>
Content-Type: application/x-www-form-urlencoded;charset=utf-8
Origin: https://gemini.google.com
Referer: https://gemini.google.com/
Cookie: <jar>
X-Same-Domain: 1
x-goog-ext-525001261-jspb: [1,null,null,null,null,null,null,null,[4,5,6,8],null,null,null,null,null,null,null]
x-goog-ext-73010989-jspb: [0]
```

Body: `at=<SNlM0e>&f.req=` followed by the URL-encoded form of

```
[[["MaZiqc","<payload>",null,"generic"]]]
```

**The nesting is TRIPLE**: the payload string (itself JSON, e.g.
`[13,null,[1,null,1]]`) sits inside the RPCData array inside the `f.req`
array. Getting this wrong yields an `af.httprm` 400. Two payloads are run in
practice: `[13,null,[1,null,1]]` and `[13,null,[0,null,1]]`.

The SDK's UA is `axios/1.19.0`; the harness replicated it. Unknown whether
Google requires it.

### 6.4 Response framing

The response body is the `)]}'` anti-XSSI prefix followed by frames of

```
<utf16-byte-length>\n<JSON>
```

Chat list extraction: take frame `[2]` (a string) → `JSON.parse` → its `[2]`
array; per chat: `[0]` = conversation id, `[1]` = title, `[2]` = pinned flag,
`[5]` = timestamp pair.

### 6.5 SDK transport facts (and the static-`models()` trap)

- The SDK constructs its client from ONLY `secure_1psid` + optional
  `secure_1psidts` — a **2-cookie wire surface**. No companion cookies are
  ever sent by the SDK. (The ablation's sdk-minimal variant confirms 2
  cookies suffice for init + listChats when fresh.)
- The SDK passively merges `Set-Cookie` after each call; no rotation anywhere
  in the SDK.
- **TRAP: `models()` in gemini-web-sdk is a STATIC TABLE — zero network.**
  The historical "models probe" was unknowingly just the init GET. Any probe
  must be an init-GET or a real RPC (e.g. listChats limit 1); `models()`
  result contents prove nothing about the RPC surface.

---

## 7 · Persistence design **[PLANNED]**

Mirrors notebooklm's resolved hazard set, adapted to our ledger's scar tissue:

- **Full-jar capture with a domain-policy filter.** REQUIRED domains:
  `.google.com`, `gemini.google.com`, `accounts.google.com`. OPTIONAL/never by
  default: youtube / mail / docs cookies (data minimization — a stolen
  `storage_state.json` should not open Gmail). **Name-based subset filtering
  is BANNED** — all three ledger bugs (A1) were name-set filters
  (`REQUIRED_COOKIES`, `COOKIE_NAMES_OF_INTEREST`, `REFRESH_COOKIE_NAMES`).
  The filter axis is domain, never cookie name.
- **Snapshot/delta CAS save.** Snapshot `(name, domain, path) → value` at
  load; on save, write only deltas whose on-disk value still matches the
  snapshot. Prevents a stale in-memory jar from clobbering a fresher disk
  state a sibling process rotated (notebooklm #361 — the bug in our own SDK
  family; our ledger's L2-corruption entries are the same class).
- **Atomic writes** — temp file + rename; never truncate-in-place.
- **Cross-process lock** with `LockUnavailableError` semantics: Windows
  create/retry; **fail-closed for full-file writers, fail-open for CAS merges**
  (the CAS guard itself prevents lost updates, so availability wins there).
- **Cookie identity is `(name, domain, path)`** — never name-only, never
  `(name, domain)` (path-collapse hazard).

---

## 8 · Validation gating and the status probe **[CURRENT]**

Two tiers plus one conditional, implemented 2026-12-05 — informed by, but
isolated from, capture policy. The **executable authority is
`src/auth/cookie-policy.ts`**, the shared policy module (ported from
notebooklm-py's `cookie_policy`, adapted to Gemini's live-validated rules):
`missingRequiredCookies` computes the tier-1 set, `hasValidSecondaryBinding` /
`secondaryBindingIsLive` decide the PSIDTS waiver, `hasRequiredOsid` pins the
app-host OSID rule, `rotateEligible` gates the L1 POST. Every consumer — the
validator gate, the login capture gate, `isActive` status reporting, recovery
preconditions — routes through that module so the surfaces cannot drift
(the doc mirror below must not drift from it either; the doc-pointer
invariant `tests/auth-regression/invariant-post-nov-fixtures.test.ts` pins
this section records the rule).

- **Tier 1 (raise, typed `SessionValidationError`, one message per missing
  cookie, each naming `gemiterm auth` as the remedy):** `__Secure-1PSID`
  present; `SID` present; and **host-only `OSID` — name exactly `OSID`,
  domain `gemini.google.com`** (`__Secure-OSID` does NOT substitute;
  row/domain-aware whenever storage rows are available, best-effort
  name-only fallback without them). The OSID raise implements the
  2026-11-20 app-host requirement (§2.1, §3.3 update): without it
  gemini.google.com 302s to ServiceLogin, so the classifier would return
  `dead` anyway — the gate just fails earlier, with an actionable message
  naming the cookie, the domain, and the remedy.
- **Tier 1 conditional — `__Secure-1PSIDTS`:** required (present AND
  RFC-6265-routable to `gemini.google.com` — the existing scope/expiry
  check) **only while the secondary binding is incomplete or expired.**
  Waiver semantics: a live binding — `OSID`, or `APISID`+`SAPISID` together
  with bare `LSID`, over unexpired rows (expiry read the way the loader
  reads it: epoch seconds, `<=0`/absent = session cookie = live, malformed =
  the row does not count) — waives BOTH the presence requirement and any
  routability expectation on PSIDTS rows (ablation row 2, §3.3 update).
  When PSIDTS is required, the old routability raise (`expired or not
  routable … present scopes: […]`) still fires.
- **Tier 2 (warn once):** companion set present (`SID`/`HSID`/`SSID`/
  `APISID`/`SAPISID`/`SIDCC`/`NID`) — defense in depth for the un-ablated
  surfaces (StreamGenerate, readChat), never a capture trim. (Currently
  unreachable through the tier-1 gate: `SID` is both tier-1 and a companion,
  so every tier-1-valid jar carries a companion.)
- **Login capture gate** (`CookieSession.waitForGate`): accepts the capture
  iff the observed browser rows hold ALL of a gemini-routable
  `__Secure-1PSID` (unchanged), the required OSID row via `hasRequiredOsid`,
  and `__Secure-1PSIDTS` routable **OR** `secondaryBindingIsLive` over the
  observed rows — the same predicates as the validator, from the same module
  (T6, ticket #44; reverses fix-7's accepted risk). The pre-save backstop IS
  `validator.validate` on the domain-filtered payload — gate and backstop
  share the one rule set; a failing payload is never persisted and any
  pre-existing jar is preserved byte-for-byte.
- **SDK wire surface:** the client receives the **full gemini-routable cookie
  header** — every jar row routable to `GEMINI_APP_URL`, the exact row set
  the session classifier sends (no-drift invariant,
  `tests/auth-regression/invariant-sdk-wire-surface.test.ts`) — not
  PSID(+PSIDTS) only (T3, ticket #41). Google's 2026-11-20 rule makes the
  narrow 2-cookie surface 302 even on a perfect jar.
- **`isActive` / status:** binding-aware via the policy module — active =
  `__Secure-1PSID` + `SID` + tier-1 OSID present AND (`__Secure-1PSIDTS`
  present OR `secondaryBindingIsLive(rows)`); never the old name-only
  PSID+PSIDTS check.
- **`gemiterm status` probe:** the §2.6 classifier, read-only, no side
  effects — init tokens + listChats. It remains the ONLY liveness oracle;
  cookie requirements and rotation outcomes never decide validity
  (anti-pattern 3).

---

## 9 · Canaries and signals

Tripwires that would shift the threat model:

| Signal | Meaning | Action |
|---|---|---|
| `RotateCookies` 401 in production | DBSC extended to non-Chrome paths | Harden browser-backed L3; build the CDP-attach arm |
| `RotateCookies` 200-but-no-PSIDTS | Account/session-dependent: withheld 4/4 on `dhb-zeek` (2026-08-15); mints on `evs-diegohb` (2026-12-05) — §5.3 update | Treat as no-heal, never fatal; L1 stays first rung, L3 the fallback |
| Phantom detected on a fresh (< 10 min) session | Not rotation drift | Investigate risk-scoring / IP / other-client supersession |
| Init GET serves tokens again after a RotateCookies `hfcr`-only probe | L1 mint recovered — **FIRED 2026-12-05** | Done: L1 promoted to first rung at every trigger site (§4.1, T7) |
| Chrome DBSC GA / Workspace session-binding leaves beta | Enforcement wave approaching | Reassess L4 master-token and CDP plans |

---

## 10 · References

- [teng-lin/notebooklm-py — auth-cookie-lifecycle.md](https://github.com/teng-lin/notebooklm-py/blob/main/docs/auth-cookie-lifecycle.md)
  — the structural model for this doc; source of the four-timers table, the
  recovery-ladder taxonomy, the RotateCookies wire, and the A3/A4
  anti-patterns adapted above.
- notebooklm ADRs:
  [ADR-0023 master-token headless auth](https://github.com/teng-lin/notebooklm-py/blob/main/docs/adr/0023-master-token-headless-auth.md)
  (L4 design), ADR-0029 canonical storage writer, ADR-0030 one recovery
  ladder.
- [HanaokaYuzu/Gemini-API](https://github.com/HanaokaYuzu/Gemini-API) —
  upstream reference for the `RotateCookies` sentinel
  (`src/gemini_webapi/utils/rotate_1psidts.py`).
- [W3C DBSC spec](https://w3c.github.io/webappsec-dbsc/).
- In-repo: [docs/cookie-ablation-findings.md](cookie-ablation-findings.md),
  [docs/archive/phantom-bug-synthesis.md](archive/phantom-bug-synthesis.md),
  [docs/PLAYWRIGHT_CLI_API.md](PLAYWRIGHT_CLI_API.md),
  [AGENTS.md](../AGENTS.md).

---

## 11 · Relationship to current code + OpenSpec

This doc is the design target for the planned **`CookieSession` deep-module
replacement**: a single `ensureSession(profile)` facade over collaborators
capture / store / rotate / validate / recover, with an injectable clock and
async-first APIs per repo convention. The current spread
(`ProfileAuthManager`, `AuthService`, `CookieMonitor`, `cookie-rotation.ts`,
`cookie-storage-service.ts`, `GeminiClientService` persistence) becomes the
module's internals.

**Grilling-settled scope for v1** — full mirror of notebooklm minus the
master token:

- browser capture via the persistent profile (full jar, domain filter);
- L1 best-effort rotation with the §4.1 guards;
- two-tier validation with routability (§8);
- reactive phantom detection at the response layer (§2.6);
- L3 browser-backed refresh in v1 (§4.3).

**Open (unsettled) items, stated honestly:**

- **Capture driver** — playwright-cli subprocess (the validated path; matches
  the repo's existing `@playwright/cli` architecture) vs. the direct
  playwright package (fewer moving parts, new dependency shape).
- **CAS + lock scope** — which writes are full-file (fail-closed) vs. CAS
  merges (fail-open); lock granularity per profile vs. per file.
- **Keepalive surface details** — REPL hook placement, `GEMITERM_KEEPALIVE`
  floor/default interplay with L1's throttle.
- **OpenSpec change sequencing** — the ladder touches the `auth` spec delta
  already carried by open changes (`cookie-jar-integrity` implemented but not
  archived; the `auth-daemon` proposal `f747fc6` reframed as L7+L3 per §4.7);
  archive order matters to avoid delta conflicts.

---

## Appendix: field notes & bug history

### A1 · Bug history: the phantom saga (v2.4.0 → v2.7.x)

Condensed from [docs/archive/phantom-bug-synthesis.md](archive/phantom-bug-synthesis.md)
(the write-once ledger is authoritative for detail). Several of its
hypotheses are now **disproven by the 2026-08-15 ablation** — noted inline;
do not re-litigate them.

| When | Event | Verdict today |
|---|---|---|
| v2.4.0 (and earlier) | `CookieMonitor` filters the browser jar to `REQUIRED_COOKIES` = {PSID, PSIDTS} before persisting — every capture path (headed login, silent refresh) produces a 4-cookie jar. | Real bug, fixed `6bc51f6` (2026-08-06). **But its causal story — "listChats needs companions" — is disproven**: the trimmed jar works when fresh; the recurring 0-chats symptom was PSIDTS decay. The fix stands as jar hygiene. |
| v2.6.0–v2.6.2 | Detection + rotation arc: L1 `RotateCookies` POST, `models()` probe, L2 escalation on server decline, `(name, baselineValue)` merges. | Operated on an already-trimmed jar, and on misread rotation signals. The probe trap: `models()` is a static table (§6.5) — the probe only ever re-ran the init GET. |
| 2026-08-06 PM | **4-cookie discovery**: live jars show exactly PSID+PSIDTS on `.google.com`/`.youtube.com`; "next expiry 364d" yet 0 chats. Capture fix lands (`6bc51f6`). | The discovery was correct as a jar-integrity finding. The ablation later showed the same 4-cookie shape probes OK when PSIDTS is fresh — the *decay*, not the *width*, caused the symptom. |
| 2026-08-06–09 | Recovery-ladder recurrences: RotateCookies 401 treated as session death kills valid sessions (fixed `85f3e7f`); full-mode L2 `mergeCookies` replaces companions with another session's cookies (removed `f681c66`); targeted L2 filters to `COOKIE_NAMES_OF_INTEREST`, discarding `__Secure-1PSID` rotation (`0f9154f` introduced, `f681c66` amplified, fixed 2026-08-10). | The **three capture-path filtering bugs** — one pattern, three name-set filters (§7's ban). The 401 episode is anti-pattern A2.3. |
| 2026-08-08–11 | Dormancy characterized: phantom onset ≤ ~1h15m idle, dead by ~6–9 h; WSL cross-check proves code-not-environment; reactive response-layer phantom detection lands. | Consistent with the ablation: PHANTOM is an earlier stage of the same PSIDTS decay that ends in DEAD. |
| 2026-08-15 | **Ablation study** (this doc's §3.3, §5.3): root cause proven server-side PSIDTS supersession under zero rotation; L1 PSIDTS-withholding observed; L3 resurrection validated. | Closes the saga: the phantom bug was never capture width, probe design, or merge semantics alone — it was an unrotated freshness cookie plus three filtering bugs compounding the damage. |

### A2 · Anti-patterns (each with our own scar tissue)

1. **Name-subset cookie filtering.** `REQUIRED_COOKIES` capture-trim,
   `COOKIE_NAMES_OF_INTEREST`, `REFRESH_COOKIE_NAMES` — three ledger bugs, one
   pattern. The permanent fix is no name filters at all: domain-policy filter
   + `(name, domain, path)` merge (§7).
2. **Persisting on login-redirect pages** (notebooklm #312 / A4). An
   unconditional `state-save` after a page that redirected to
   `accounts.google.com` sign-in persists anonymous cookies over real auth
   cookies. Gate saves on confirmed-authed state (§4.3).
3. **Treating the RotateCookies response as a session-validity oracle.** Two
   ledger entries: 401-kills-valid-session (2026-08-09); 200-but-no-PSIDTS
   triggering harmful L2 (2026-08-06). It is a rotation endpoint, not a probe.
4. **Last-writer-wins full-jar saves from stale in-memory jars** (notebooklm
   #361 class; our L2-corruption entries). Snapshot/delta CAS or nothing.
5. **Trusting cookie `expires` attributes.** Supersession makes them
   meaningless — a 365-day-stamped PSIDTS can already be rejected (§2.5).
6. **The static-`models()` probe trap.** `models()` does no network (§6.5);
   probes must be init-GET or a real RPC.

### A3 · Ruled-out experiments

- **WebDriver-stealth tools for Google login** (`undetected-chromedriver`,
  `selenium-stealth`, `playwright-stealth` — notebooklm A3): Google's signal
  fusion wins; repeatedly broken across Chrome bumps. Not for Google flows.
- **Client-side DBSC**: impossible from a non-browser client — the W3C spec
  is TPM/attestation-bound by construction. Escape is the L3 browser path /
  CDP attach, not a reimplementation.
- **Reading Chrome's cookie DB on Windows**: Chrome 127+ App-Bound Encryption
  makes it admin-or-bust. If browser-cookie import is ever added, **Firefox is
  the viable rookiepy path**.

### A4 · Open questions

- Does RotateCookies PSIDTS-mint recover (DBSC rollback)? Re-verify
  periodically (§5.3, §9).
- Do `StreamGenerate` (send) and `hNvQHb` (readChat) need companions? Not
  ablated; Tier-2 warning covers the gap until tested.
- Does the phantom→dead boundary have a predictable clock? Observed ~1–2 h
  phantom onset (tightest floor ~1h15m idle) and dead by 9 h; the exact curve
  is unknown, and no local signal predicts it.
- Two-account replication of the ablation matrix — pending (offered, not yet
  required for design decisions).

---

## Changelog

- **2026-12-05** — gemini-web-sdk 3.0.0 adoption (issue #50, no wire change):
  dependency `^2.3.0` → `^3.0.0` (TypeScript migration, dual ESM/CJS dist
  build, `index.ts` entrypoint). `src/services/gemini-client-wrapper.ts` now
  passes the full gemini-routable row set through the SDK's typed `cookies`
  constructor option (`GeminiCookies`) instead of mutating `client.cookies`
  after construction; the post-construction mutation is deleted.
  `secure_1psid` is still passed as the SDK's documented fallback (option
  entries take precedence). The no-drift invariant
  (`tests/auth-regression/invariant-sdk-wire-surface.test.ts`) pins that the
  constructor map equals the session classifier's routable header row set and
  that no post-construction cookie write occurs — the on-the-wire `Cookie`
  header is unchanged. Smoke tests pin the `require()` CJS resolution path
  under Bun against the real 3.0.0 build.
- **2026-12-05** — post-Nov auth adaptation: shared cookie-policy module +
  validator/wire/capture/rotation/recovery wiring (spec #38, tickets
  #39–#45; openspec/changes/adapt-auth-2026-11). Symptom:
  after Google's 2026-11-20 change every auth flow fails on healthy profiles —
  `PSIDTS rotation timed out … (no change from baseline)` followed by the
  fatal `Could not rotate __Secure-1PSIDTS … the browser session appears
  signed out server-side` — because no code surface modeled the
  live-validated rules: host-only `OSID` on `gemini.google.com` is tier-1
  (ablation rows 3–6), and `__Secure-1PSIDTS` is optional while the secondary
  binding is complete and unexpired (ablation row 2). Changes (T1 slice —
  policy module only; later 2026-12-05 sub-entries extend it as T2–T7 wire
  call sites):
  - New pure policy module `src/auth/cookie-policy.ts` (the single shared
    rule set, ported from notebooklm-py #2534 @d6344c73, adapted to Gemini):
    `hasValidSecondaryBinding` (:42 — `OSID`, or `APISID`+`SAPISID` together
    with bare `LSID`; the pair alone fails per notebooklm-py #1977),
    `secondaryBindingIsLive` (:84 — completeness among unexpired rows; expiry
    read like `isRoutableTo` at `src/auth/cookie-validation.ts:32`: epoch
    seconds, `<=0`/absent = session cookie = live, malformed/non-numeric = row
    does not count), `missingRequiredCookies` (:137 — tier-1
    `__Secure-1PSID`+`SID`+`OSID`@`gemini.google.com`, row/domain-aware OSID
    check when storage rows are passed with a best-effort name-only fallback;
    `__Secure-1PSIDTS` reported missing only when absent AND the binding does
    not hold), `rotateEligible` (:170 — `SID` + `OSID` or `APISID`+`SAPISID`,
    deliberately without the LSID conjunct: the RotateCookies POST
    precondition must not gate on the post-recovery condition, notebooklm-py
    #2061).
  - Constants `SID_COOKIE_NAME` (:5), `OSID_COOKIE_NAME` (:16),
    `OSID_REQUIRED_DOMAIN` (:17), `SECONDARY_BINDING_TRIPLE_NAMES` (:18),
    `SECONDARY_BINDING_PAIR_NAMES` (:19) in `src/auth/auth-constants.ts`.
    `COMPANION_COOKIE_NAMES` keeps its pre-existing warn-set semantics —
    OSID/LSID awareness lives in the policy module, not the companion set.
  - No jar filtering introduced: the module exports requirement predicates
    only; capture/persistence keep filtering by domain only.
  - Invariant coverage: tests/auth-regression/invariant-cookie-policy.test.ts,
    tests/auth/cookie-policy.test.ts.
  - T3 sub-entry — validator tier-1 gate rewritten onto the policy module
    (`src/auth/cookie-validation.ts`; OSID strictness per decision #48: hard
    raise with an actionable message). `CookieValidator.validate` now raises
    `SessionValidationError` on any `missingRequiredCookies` hit: absent
    `__Secure-1PSID` (unchanged message), absent `SID` (new explicit raise,
    same shape), absent host-only `OSID` @ `gemini.google.com` (names the
    cookie, the domain, `__Secure-OSID` non-substitution, and
    `Run 'gemiterm auth' to authenticate.`), and absent `__Secure-1PSIDTS`
    when the secondary binding is incomplete or expired (the waiver no longer
    applies). The routability raise (`expired or not routable … present
    scopes: […]`) now fires ONLY while PSIDTS is required (binding not live
    per `secondaryBindingIsLive` over the storage rows); a live binding
    waives both PSIDTS presence and any routability expectation on its rows
    (ablation row 2). Tier-2 companion warn-once code is unchanged; note it
    is now unreachable through `validate()` because SID is both tier-1 and a
    companion name, so every tier-1-valid jar carries a companion.
  - T3 sub-entry — SDK wire surface (the "hidden second break"): the SDK
    client no longer receives PSID(+PSIDTS) only. `toSdkCookieConfig`
    (`src/auth/cookie-session.ts`) now hands over `routableCookies` = every
    jar row routable to `GEMINI_APP_URL`, computed by the new shared
    `routableCookieRows` helper in `cookie-validation.ts` — the exact row set
    `session-classifier.ts:buildCookieHeader` sends on its probe, so the
    classifier header and the SDK header cannot drift (no-drift invariant).
    `gemini-client-wrapper.ts` populates `client.cookies` from that row set
    (the SDK flattens it into one Cookie header per request; live-validated
    shape: 200 + SNlM0e on gemini.google.com with exactly such a header),
    and `forProfile` passes the row set through. The CLI loader/cache
    construction sites (`src/cli/index.ts`) use `toSdkCookieConfig` instead
    of hand-flattening. Arming/cache semantics unchanged: `lastArm`,
    `ensureSession` staleness, and the default-client cache still key on the
    routable PSIDTS value (or null) — only the wire surface changed.
  - T3 sub-entry — status surface: `isActive`
    (`src/infrastructure/storage.ts`) is binding-aware via the policy module
    instead of name-only PSID+PSIDTS: active = `__Secure-1PSID` + `SID` +
    tier-1 OSID row present AND (`__Secure-1PSIDTS` present OR
    `secondaryBindingIsLive(rows)`). `getCookieExpiryTimestamp` untouched.
  - T3 deliberate re-pins (old contract → new contract, all disclosed):
    legacy pre-Nov jars without SID/OSID (2-cookie shape, `freshFullJar`,
    `trimmedFourCookieJar`) now fail validation and the capture backstop
    rejects OSID-less state-save payloads, so the trimmed 4-cookie artifact
    capture flips from "persisted as-is" to rejected
    `LoginUnroutableError` with the pre-existing jar byte-preserved; the
    no-name-filter capture invariant re-pins on the post-Nov full jar.
  - T3 invariant coverage: tests/auth-regression/
    invariant-validator-contract.test.ts (post-Nov fixture ablation
    contracts: `postNovFullJar` passes, `bindingOnlyNoPsidtsJar` passes,
    `noOsidJar` fails naming OSID+domain+remedy, `expiredBindingJar` fails
    via the PSIDTS-required path), tests/auth-regression/
    invariant-sdk-wire-surface.test.ts (new: no-drift config/row pin for
    `postNovFullJar`, `bindingOnlyNoPsidtsJar` and a youtube-scope-trap jar;
    wrapper `client.cookies` population incl. the PSIDTS-null case; arming
    semantics unchanged), tests/auth/cookie-validation.test.ts (matrix),
    tests/auth/cookie-session.test.ts, tests/auth/rotation-wait-completion
    .test.ts, tests/infrastructure/storage.test.ts,
    tests/services/gemini-client-wrapper.test.ts,
    tests/auth-regression/invariant-capture-integrity.test.ts.
  - T4 slice (ticket #42) — L1 HTTP RotateCookies rung implemented:
    - New `src/auth/rotation-client.ts` (`RotationClient.rotate(profile)`):
      best-effort POST to `https://accounts.google.com/RotateCookies`, body
      exactly `[0,"-0000000000000000000"]` (valid JSON — the reference
      `[000,…]` sentinel is now HTTP 400 invalid JSON),
      `Content-Type`+`Origin`+browser UA headers, 15 s timeout
      (`AbortSignal`), redirects followed, `fetch` injectable (no network in
      CI).
    - Request-jar composition strips `OSID`/`__Secure-OSID` from the OUTBOUND
      header only (host-scoped to gemini, moodRobotics#1) — the STORED jar
      keeps every row; composition-not-filter is the module's headline
      docstring and a pinned invariant.
    - Guards before firing: `rotateEligible` on the allowed-domain row names
      (no POST when ineligible), 60 s mtime-keyed floor (a jar written < 60 s
      ago skips — supersedes §4.1's planned POST-time key, noted there; the
      keepalive/refresh cadence makes fresh-mtime the common case), and a
      per-profile in-process claim (module-level set keyed on the canonical
      profile path) so concurrent callers share one POST; cross-process
      coordination stays with the refresh-runner lock.
    - Result taxonomy (never a liveness verdict — anti-pattern 3, stated in
      the module docstring): 2xx + minted gemini-routable unexpired
      `__Secure-1PSIDTS` ⇒ `{rotated:true, minted:[…]}` (the
      PSIDTS+3PSIDTS+SIDCC+1PSIDCC+3PSIDCC rows from Set-Cookie); 2xx
      without one ⇒ `{rotated:false, withheld:true}` (no heal, persists
      nothing); 401 ⇒ `{rotated:false, definitive:true}` (DBSC-challenged;
      callers must not retry L1, they fall through to L3); 400 ⇒
      `{rotated:false}` with a distinct wire-drift warn; network
      error/timeout ⇒ `{rotated:false, error:RotationRequestError}` (new
      typed error in `src/core/errors.ts`), swallowed — no throw to callers.
    - Persistence: minted rows merged via `CookieStore` CAS on identity
      `(name, domain, path)` with the full merged jar as the target list
      (partial target lists would tombstone sibling rows); only rows whose
      value actually changed are written, and a no-change mint performs no
      write at all.
    - `BROWSER_USER_AGENT` hoisted to `src/auth/auth-constants.ts` and now
      shared by `session-classifier.ts` and the rotation client (one probe
      UA, no drift); `SECURE_OSID_COOKIE_NAME` added alongside the existing
      OSID constants.
    - Lifecycle doc §5.1 updated to the live-validated wire (`[0,…]` body,
      browser UA, OSID-strip composition rule, 401=DBSC-definitive and the
      full response taxonomy) and §4.1's throttle bullet annotated with the
      implemented mtime key; the full doc pass stays with T8.
    - No callers wired (recovery/keepalive/runner consume this in T5/T7);
      `browser-refresher.ts` and `playwright-cli-driver.ts` untouched.
    - Invariant coverage: tests/auth-regression/invariant-rotation-client.test.ts
      (eligibility-no-network, withheld-persists-nothing, definitive-401
      shape, strip-is-request-only with the stored jar intact, CAS sibling
      safety) + tests/auth/rotation-client.test.ts (wire contract, OSID
      strip, mint parsing, withheld/401/400/network classification, guards,
      CAS merge).
  - T5 slice (ticket #43) — recovery verdict ladder rewritten; rotation
    failure is no longer terminal on an authenticated session:
    - `RecoveryRung.recover` (`src/auth/recovery.ts`) now runs: await
      in-flight rotation (unchanged, `CookieSession.recover`) → **L1**
      `RotationClient.rotate` (fast, no browser; a mint ⇒ re-arm + success
      without opening any browser — pinned by a driver-fake spawn counter) →
      **L3** `rotatePsidts` under `recover-<profile>` (only when L1 was
      ineligible / withheld / definitive-401 / failed; guard shapes
      `rateLimited` and `inFlight` skip L3 — a rotation just landed or is
      still running, so the verdict rung decides) → **verdict rung**: the
      session classifier (`init GET + listChats`) runs BEFORE any fatal
      error. `live` OR `phantom` ⇒ recovery SUCCEEDS (re-arm from the
      stored jar; no error). `dead` ⇒ fatal `AuthenticationError`. A
      classifier that throws/unreachable ⇒ the existing generic
      `Session refresh failed …` wrap — never a signed-out claim without a
      verdict.
    - **Phantom is authenticated** (ticket-text correction): the ticket body
      said classifier `phantom`/`dead` ⇒ fatal; that is wrong for `phantom` —
      a phantom session is a signed-in session with zero chats
      (`SessionState`, `src/core/types.ts`). Recovery SUCCEEDS on `phantom`,
      identically to `live`. The fatal path is exclusive to `dead` and to
      unreachable/exception classifier failures (generic message).
    - Pinned-message change (deliberate, invariant-rotation-single-flight):
      OLD `Could not rotate __Secure-1PSIDTS for profile '<p>' (no change
      from baseline within the rotate budget) - the browser session appears
      signed out server-side. Run 'gemiterm auth' to re-authenticate.` → NEW
      `Session for profile '<p>' confirmed signed out server-side by the
      live session check (rotation could not refresh __Secure-1PSIDTS). Run
      'gemiterm auth' to re-authenticate.` The string `signed out
      server-side` is now emitted ONLY after a confirming `dead` verdict
      (doc anti-pattern 3: rotation outcomes are never a liveness oracle);
      the error also now carries `{profileName, sessionState: "dead"}`.
    - Wiring: `createCookieSession` (`src/auth/cookie-session.ts`)
      constructs the shared `RotationClient` (same `CookieStore` + logger)
      and hands it to the rung alongside the classifier seam;
      `waitForRotation`/await-in-flight semantics are untouched (pinned by
      invariant-await-rotation); `browser-refresher.ts` internals and
      `playwright-cli-driver.ts` argv untouched.
    - Invariant coverage: tests/auth-regression/
      invariant-rotation-single-flight.test.ts (verdict-ladder pins + the
      classifier-gated signed-out message pin + L1-mint-never-spawns-browser
      spawn counter), tests/auth/recovery.test.ts (ladder order, L3 trigger
      set, live/phantom success, dead fatal, classifier-throw generic wrap,
      re-arm on every success path),
      tests/auth-regression/invariant-capture-integrity.test.ts (L3
      on-disk propagation now behind an L1 no-mint gate).
  - T6 slice (ticket #44) — login capture gate aligned to the post-Nov
    policy; **reverses fix-7's accepted risk**. Rationale (notebooklm-py
    #2534 + live ablation 2026-12-05): Google sign-in frequently does NOT
    mint a `.google.com` PSIDTS, and host-only `OSID` on
    `gemini.google.com` is the app-host requirement since 2026-11-20 — under
    fix-7 the gate demanded a gemini-routable PSID/PSIDTS pair, so a healthy
    binding-only capture hung for the whole budget and then failed with
    `LoginUnroutableError`.
    - `CookieSession.waitForGate` (`src/auth/cookie-session.ts`) now accepts
      the capture iff the observed browser rows hold ALL of: a
      gemini-routable `__Secure-1PSID` (unchanged); host-only `OSID` @
      `gemini.google.com` via the policy module's `hasRequiredOsid` (now
      exported; `__Secure-OSID` does not substitute — decision #48);
      `__Secure-1PSIDTS` routable OR `secondaryBindingIsLive` over the
      observed rows. The gate polls raw browser rows (domains/expiries
      included), so the row-aware policy predicates apply to them directly.
    - Pre-save backstop is now exactly `validator.validate(payload)` + jar
      preservation on throw: the duplicate PSIDTS-specific rejection WAS the
      old gate's routable-pair requirement and is gone with the rewrite —
      gate and backstop share the one T3 rule set (no-drift).
    - `LoginUnroutableError` guidance computes the missing requirements from
      the last observed rows and names them precisely (`__Secure-1PSID` /
      `OSID` @ `gemini.google.com` with the `__Secure-OSID` non-substitution /
      `__Secure-1PSIDTS` required-unless-binding-live) plus the remedy
      (reload the gemini.google.com/app page or re-run `gemiterm auth`). The
      typed default message in `src/core/errors.ts` states the same
      contract. The saw-evidence trigger widened from "PSID and PSIDTS both
      named" to "any of PSID/PSIDTS/OSID named", so OSID-less and
      binding-expired shapes get the actionable error instead of the
      misleading "No auth cookies detected" `LoginTimeoutError`;
      `LoginTimeoutError` itself (no gate cookie name ever observed)
      unchanged.
    - `confirm()` adds one dim line — `OSID @ gemini.google.com: ✅/❌ ·
      secondary binding live/incomplete/expired`; output otherwise stable.
    - Not touched (owned elsewhere): `recover()`/`recovery.ts` (T5),
      `waitForRotation`, arming/staleness, driver argv.
    - Fixture note: the T2 `bindingOnlyNoPsidtsJar` shape fits the observed
      capture rows directly (every domain passes the domain-only filter,
      far-future expiries), so no capture-specific fixture variant was
      needed; the invariant drives gate → backstop → `saveFullJar` on it.
    - Invariant coverage: tests/auth-regression/
      invariant-capture-integrity.test.ts (new `capture gate policy
      alignment` block: binding-only capture satisfies gate, backstop, and
      persists the PSIDTS-less jar; OSID-less rows never satisfy the gate —
      OSID-naming guidance, byte-preserved jar, state-save never read;
      `__Secure-OSID` substitution never satisfies; expired binding rows
      without PSIDTS never satisfy; the trimmed 4-cookie artifact re-pins
      from backstop-rejected to GATE-rejected) + tests/auth/
      cookie-session.test.ts (gate matrix: happy path unchanged, #2534 shape
      accepts and persists, expired-PSIDTS-with-live-binding accepts, no-OSID
      guidance, `__Secure-OSID`-only timeout, expired-binding guidance,
      anonymous-only unchanged) + the T1/T3/T4 invariant files re-run
      unchanged.
  - T7 slice (ticket #45, decision D1) — rotation engine demoted to the
    fallback rung at every trigger site; routine staleness never opens a
    browser:
    - Shared L3 trigger set: new `browserFallbackWorthy`
      (`src/auth/rotation-client.ts`) — `ineligible || withheld ||
      definitive || error` — replaces recovery's private `browserWorthy`
      (delegating now) and is consumed by ALL FOUR sites, so the trigger set
      cannot drift between the ladder, the runner, the keepalive, and manual
      refresh. Guard shapes (`rateLimited`: the fresh mtime proves a rotation
      just landed; `inFlight`: another caller owns this process's POST) are
      NOT browser-worthy at any site — they resolve "no rotation" quietly.
    - Detached runner (`src/auth/refresh-runner.ts` `runRefresh`): L1
      `RotationClient.rotate` first → an L1 mint returns `rotated:true` with
      the browser rung skipped entirely (D1: only one side may rotate a
      session's PSIDTS — the shared-profile DBSC race) → L3
      `rotatePsidts` only on the failure set, with the same on-disk-baseline
      mechanics as before. Lock/single-flight semantics byte-identical: the
      lock is acquired by the spawning parent and released in the finally on
      every path (L1 mint, L3 success, L3 throw, L1 contract violation). An
      L1 throw (client contract violation) degrades to "L1 failed" and still
      reaches L3 (recovery precedent). `spawnDetachedRefreshRunner` spawn/
      env/log mechanics untouched; the child's `import.meta.main` wires ONE
      shared `RotationClient`/`CookieStore` instance with the refresher (the
      T5 createCookieSession pattern).
    - Keepalive (`src/auth/session-keepalive.ts` `tick()`): L1-first inside
      the unchanged fast-path + cooldown gates. An L1 mint updates
      `lastObservedBaseline` via the existing post-rotation baseline logic
      (fed by the minted rows, store re-read fallback) and records the
      shared cooldown; L3 fires only on the failure set with
      `lastObservedBaseline` as its baseline. Failures stay warn+reschedule,
      never fatal; an L1 throw degrades to the browser rung.
    - Manual refresh (`src/auth/cookie-session.ts` `refresh()`): same
      L1-first ordering inside the unchanged cooldown gate; an L1 mint
      records the cooldown (so a following keepalive tick or refresh within
      the 60 s floor is suppressed) and skips the browser; L3 on the failure
      set records the cooldown only on a mint, as before.
      `createCookieSession` hands the SAME `RotationClient` instance to the
      recovery rung, the facade, and the keepalive; `createKeepalive` passes
      it through. Stale-arm (`ensureSession`) spawn semantics unchanged —
      the runner itself is L1-first, and `waitForRotation` observes the jar +
      runner lock, not the rung.
    - `browser-refresher.ts` and `playwright-cli-driver.ts` argv surfaces
      UNTOUCHED (regression-gated): `openHeadless`/`openHeaded`/`stateSave`
      byte-identical; the 2-poll anonymous fast-fail stays (it classifies the
      BROWSER being signed out, still correct for the L3 fallback). The L1
      mint supersedes server-side and is persisted via CAS before the rung
      resolves, so the supersession doctrine holds on the new path too.
    - Liveness semantics stay OUT of the rotation path: no site reads a
      rotation outcome as a session verdict — T5's verdict ladder owns that
      (anti-pattern 3).
    - Invariant coverage: tests/auth-regression/
      invariant-rotation-demotion.test.ts (NEW: driver-fake spawn counters —
      L1 mint ⇒ `openHeadless` count 0 and the minted jar on disk, for the
      runner via the REAL BrowserRefresher + REAL RotationClient with
      hermetic fetch; L1 ineligible ⇒ exactly one browser rotation;
      keepalive and facade-refresh legs), tests/auth-regression/
      invariant-rotation-single-flight.test.ts (runner lock lifecycle with
      L1-first: released + re-acquirable after L1-mint, L1-failure→L3, and
      crashed-browser runs), tests/auth-regression/
      invariant-await-rotation.test.ts (an L1-minted jar observed in the
      same poll window as the released runner lock still re-arms the
      waiter), tests/auth-regression/invariant-keepalive-baseline.test.ts
      (post-L1-mint baseline through the real client),
      tests/auth/refresh-runner.test.ts (L1-first order, D1 skip, failure
      set, guard shapes, contract-violation degradation, lock release on all
      paths), tests/auth/session-keepalive.test.ts, tests/auth/
      cookie-session.test.ts (refresh L1-first + cooldown semantics).
      `invariant-bunx-only-invocation.test.ts` and
      `invariant-cross-os-profile-guard.test.ts` pass UNCHANGED.
  - T8 slice (ticket #46) — lifecycle-doc consistency pass + OpenSpec delta;
    no code changes. Goal: the canonical doc matches the post-Nov reality
    without contradicting the 2026-08-15 empirical record (authority order:
    this doc > ablation findings > everything else):
    - TL;DR + header block: the three 2026-08-15 ablation claims marked as
      dated records; new dated update paragraph (2026-11-20 host-only OSID
      requirement, PSIDTS-optional-with-live-binding, RotateCookies mint,
      L1-first ladder); ladder/status summary lines brought to the
      implemented state; `Last Updated` bumped.
    - §2.1: the "No `OSID` in Gemini's jar" record kept as dated history +
      the 2026-11-20/2026-12-05 update (bare host-only `OSID` @
      `gemini.google.com` required, `__Secure-OSID` optional/non-substituting,
      ecosystem cross-references, `hasRequiredOsid` pointer).
    - §3.3: heading now `**[VALIDATED 2026-08-15 · UPDATED 2026-12-05]**`;
      the pre-Nov accept-rule model marked as dated history; added the
      2026-12-05 six-probe ablation table + RotateCookies mint row, the
      post-2026-11-20 accept-rule model (tier-1 `SID` + `__Secure-1PSID` +
      host-only `OSID`; `__Secure-1PSIDTS` required only while the secondary
      binding — `OSID`, or `APISID`+`SAPISID`+bare `LSID` — is incomplete or
      expired), and the local-gating rationale (the app host 302s OSID-less
      jars, so the classifier would return dead anyway — the tier-1 gate
      fails earlier with a better message). Caveats updated to cover both
      studies (the 2026-12-05 probes were init-GET only).
    - §4: L1 ladder row's "revives" cell corrected (mint observed 2026-12-05;
      withholding account-dependent); §4.1 "what it buys" updated to the
      mint reality; terminal **verdict rung** documented (await in-flight →
      L1 → L3 → classifier verdict; fatal only on a `dead` verdict).
    - §5.3: 2026-08-15 withholding record kept + dated; new 2026-12-05
      update (full mint on `evs-diegohb`, withholding is
      account/session-dependent, canary fired — L1 first rung).
    - §8: rewritten from the [PLANNED] two-tier sketch to the implemented
      rule set (tier-1 incl. OSID raise with remedy, PSIDTS waiver
      semantics, capture-gate accept-condition, binding-aware `isActive`,
      SDK wire surface = full routable header, classifier-only liveness)
      with `src/auth/cookie-policy.ts` named as the executable authority.
    - §9: both RotateCookies canary rows updated to the post-validation
      state (withholding account-dependent; mint canary FIRED 2026-12-05).
    - OpenSpec delta: openspec/changes/adapt-auth-2026-11/specs/auth/spec.md
      (MODIFIED: validator two-tier gate, ensureSession arming, SDK cookie
      selection, captureLogin gate, recovery rung, keepalive; ADDED: cookie
      policy module, L1 rotation client) + tasks.md; main specs untouched
      (deltas flow from changes).
    - New doc-pointer invariant: tests/auth-regression/
      invariant-post-nov-fixtures.test.ts gains a block asserting the
      lifecycle doc still records the 2026-12-05 ablation and names the
      policy module + this change id — keeps the canonical doc from
      silently dropping the rule the post-Nov fixtures encode.
    - Gate repair (found while verifying this slice): AUTH_SENSITIVE_PATHS
      lacked a trailing newline, and the gate's `while read` loop silently
      dropped a final newline-less line — `docs/auth-cookie-lifecycle.md`
      was listed in the file but never made it into the pathspec list, so
      doc-only changes were not actually gated. Newline added; the gate now
      sees the doc as an auth-sensitive path (verified: this change's diff
      trips CHANGED_AUTH_FILES and passes on the tests/auth-regression
      co-presence branch).
    - Invariant coverage: tests/auth-regression/
      invariant-post-nov-fixtures.test.ts (doc-pointer block); all
      T1–T7 invariant files re-run unchanged.
  - Review-fixes sub-entry (post-implementation three-axis code review of
    `841a3ed...HEAD`, 2026-12-05; branch `review/fixes`):
    - Finding (a)① — BEHAVIOR FIX: the status `isActive` expiry gate
      (`src/infrastructure/storage.ts`) is now policy-aware like its
      `validateCookies` half. It weighs only rows whose freshness the policy
      requires — tier-1 `__Secure-1PSID`/`SID` ALWAYS, `__Secure-1PSIDTS`
      ONLY while `secondaryBindingIsLive(rows)` is false (a waived PSIDTS's
      expiry is irrelevant) — and requires EVERY freshness-required row
      unexpired (earliest-expiry semantics: one expired required row vetoes
      even when a fresher sibling would mask it in the old max-over-rows).
      Consequences: an expired-PSIDTS jar under a live binding is no longer
      deactivated behind the validator's back; an expired PSIDTS with a dead
      binding (e.g. an expired OSID anchor — `validateCookies` passes it,
      being presence-only) is now vetoed by the gate itself;
      session-scoped rows (`expires <= 0`/absent) keep the
      null-means-active semantics; `getCookieExpiryTimestamp` (the status
      DISPLAY date) untouched. Disclosed re-pin: a jar whose PSID/SID
      expired while a fresh PSIDTS masked the old max now reports inactive
      (policy-correct — tier-1 identity freshness is always required).
      Tests: tests/infrastructure/storage.test.ts ("status expiry is
      policy-aware" block: waived-but-expired-PSIDTS ⇒ active;
      expired-PSIDTS-with-dead-binding ⇒ inactive; expired-PSID-under-live-
      binding ⇒ inactive).
    - Standards — L1 ladder head consolidated: new `attemptL1`
      (`src/auth/rotation-client.ts`) owns try-rotate → degrade a
      contract-violating throw to a typed `RotationRequestError` result →
      mint/guard/failure-set browser fall-through decision (routing through
      `browserFallbackWorthy`). The four near-verbatim copies in
      `CookieSession.refresh`, `RecoveryRung.recover`, `runRefresh`, and
      `SessionKeepalive.tick` collapse onto it; each site keeps its own
      post-ladder logic (cooldown records, baseline updates, re-arm,
      recovery's classifier follow-through). Recovery's delegating
      `browserWorthy` middle man and its local `RotationClientFailure` type
      are deleted. No behavior change: per-site log wording and the degrade
      messages stay byte-identical (labels "Manual refresh"/"Keepalive"/
      "Recovery"/"Refresh runner"); the demotion/single-flight/
      await-rotation/keepalive-baseline invariants and the refresh-runner,
      keepalive, recovery, cookie-session suites pass UNCHANGED — they drive
      public seams only, so no assertion moved.
    - Standards — capture-gate mirror merged: `captureSatisfied` +
      `missingCaptureRequirements` (`src/auth/cookie-session.ts`) became ONE
      `captureGate(cookies) -> {ok, missing}`; `ok` drives the accept
      decision, `missing` feeds the deadline guidance (labels
      byte-identical). `invariant-capture-integrity` and
      tests/auth/cookie-session.test.ts pass unchanged.
    - Finding (b)① — HTTP-400 semantics documented + pinned: the 400
      branch resolves to a flag-less `{rotated:false}` (wire drift — the
      endpoint rejected this client's payload contract), and
      `browserFallbackWorthy` deliberately excludes it from the L3 trigger
      set: a browser page load cannot repair a contract change, and live
      sessions are protected by recovery's classifier verdict rung;
      2xx-`withheld` IS fallback-worthy (the validated resurrect path may
      still apply). `browserFallbackWorthy`'s docstring states the ruling;
      tests/auth-regression/invariant-rotation-client.test.ts pins it
      ("HTTP 400 … deliberately NOT browser-fallback-worthy": flag-less ⇒
      false, withheld/definitive/ineligible/error ⇒ true,
      rateLimited/inFlight guards ⇒ false).
    - DEFERRED (Standards smell, disclosed): discriminated-union
      `RotationResult`. Rationale: a high-churn type change across 4 call
      sites plus the auth test suite, in the highest-regression-risk area;
      the result contract is already pinned by tests + docstring. Revisit
      only when a next auth change touches `RotationResult` anyway.
    - AGENTS.md: new "Carve-outs (review rulings 2026-12-05, spec #38)"
      block in the auth hard rules: cookie-name selection is sanctioned for
      the RotateCookies OUTBOUND request composition / merge-selection only
      (this doc §5.1; stored jars remain never name-filtered), and the
      `src/infrastructure/storage.ts` → `src/auth/cookie-policy.ts`
      layering import is ruled deliberate (single-authority; the policy
      module must stay free of io/network imports for it to hold).
    - Invariant coverage: tests/auth-regression/
      invariant-rotation-client.test.ts (new 400 non-fallback pin);
      invariant-rotation-demotion, invariant-rotation-single-flight,
      invariant-await-rotation, invariant-keepalive-baseline,
      invariant-capture-integrity re-run unchanged; full suite
      1309 tests — 1307 pass / 2 skip / 0 fail (base 1305: 1303/2/0).

- **2026-08-15** — initial version. Embeds the 2026-08-15 ablation study
  (validated): PSIDTS as sole individually-required cookie, PSIDTS
  supersession as phantom root cause, RotateCookies PSIDTS-withholding,
  L3 browser-backed resurrection. Establishes the L1–L7 ladder with
  [CURRENT]/[PLANNED]/[FUTURE] statuses, the planned persistence and
  validation-gating designs, and the `CookieSession` design target.

- **2026-08-16** — fix-4 auth-regression guards. (1) `writeFileExclusive`
  (`src/infrastructure/io.ts`) now ensures the parent directory before the
  exclusive create, so the first capture into a fresh profile dir no longer
  fails with ENOENT on the lock file. (2) Added the `tests/auth-regression/`
  invariant suite (on-disk assertions for every historical bug class), the
  auth-sensitive-path gate (`bun run check:auth-gate`), and the nightly
  mutation canary (`bun run canary:auth`). (3) Documentation consolidation:
  this doc is the canonical authority; `docs/archive/` holds the closed
  write-once ledger and superseded plans (see `docs/README.md`).

- **2026-08-17** — await-detached-rotation-on-empty-list. The first `list`
  after the phantom-onset idle window (~1h15m) armed the superseded jar,
  printed `No conversations found.`, and exited while the detached
  refresh-runner it had spawned rotated PSIDTS seconds later — the empty-result
  path raced and lost against the rotation it itself triggered. The facade now
  records the armed PSIDTS baseline + staleness at arm time and exposes
  `waitForRotation(profile)` (bounded 30 s poll of the on-disk jar for a
  PSIDTS change; passive — spawns/writes nothing; never rejects) and
  `rotationInFlight(profile)`. `list`'s empty-result path awaits an in-flight
  rotation and retries the query once before classifying — for BOTH the
  single-profile form and the aggregate default listing (field round 1 showed
  the user's plain `list` is the multi-profile fan-out, which the initial
  single-profile-only placement silently skipped); on timeout it hints on
  stderr naming the still-in-flight profiles (stdout bytes unchanged).
  Arm-first D2 is untouched — fresh jars add zero latency; the wait engages
  only after a listing already failed. Invariant coverage:
  `tests/auth-regression/invariant-await-rotation.test.ts`
  (openspec/changes/await-detached-rotation-on-empty-list).

- **2026-08-18** — cancel-auth-on-browser-close. Closing the headed browser
  during `gemiterm auth --add <profile>` previously produced a five-minute
  stream of `Gate poll failed` debug lines before the existing
  `LoginTimeoutError` finally fired — masking the user's actual action
  (cancel). `CookieSession.waitForGate` now classifies `PlaywrightCliError`
  stderr text via a new shared helper `isBrowserClosedError`
  (`src/services/playwright-cli-driver.ts`, matches `is not open` and the
  existing `not found` teardown marker, both case-insensitive, only on
  `PlaywrightCliError` instances). On a classified error the gate loop emits
  one info-level `Gate poll cancelled` log and throws a new typed
  `LoginCancelledError` (`src/core/errors.ts`); the capture `finally` still
  runs `closeSession` (now pointing at the same helper, so `is not open`
  during teardown is also swallowed). `cookieListFromState` and
  `saveFullJar` are unreachable after cancellation, so a pre-existing jar is
  preserved byte-for-byte. The CLI top-level handler renders the typed error
  as a friendly info message and exits 0; the generic `Command 'auth' failed`
  path is unchanged for every other error. `closeSession` reuses the same
  helper to swallow `is not open` during teardown (no behavior change on the
  happy path). Invariant coverage:
  `tests/auth-regression/invariant-capture-integrity.test.ts` (new
  `capture cancellation on browser close` block) + unit + integration tests
  on the gate loop, the classifier, and the `AuthCommand` propagation path
  (openspec/changes/cancel-auth-on-browser-close).

- **2026-08-18** - fix-rotation-dead-end. Field repro on two machines (3
  profiles) showed the detached rotation pipeline losing to its own
  concurrency, not to decay: `gemiterm.log` recorded concurrent runner sets
  for the same profile (each CLI invocation spawned its own detached runner -
  the old guard was per-process memory only), their playwright `open` /
  `state-save` calls failing with exit 1 as they collided on the shared
  `refresh-<profile>` session name and persistent profile dir, and both
  runners reporting `rotated=true` while the persisted jar ended up one
  rotation behind the live browser - instantly superseded server-side
  (phantom). Recovery compounded it: its own rotation reused `refresh-<profile>`
  (its `finally` close could kill a live runner's browser mid-poll), and its
  30 s wait ceiling was structurally shorter than the runner's 60 s rotate
  budget, so `list -p <profile>` could give up, trigger recovery, and race
  the very runner it was waiting for. Changes: (1) cross-process single-flight
  - `spawnDetachedRefreshRunner` acquires `<profiles>/<name>/refresh-runner.lock`
  (atomic create, pid payload, 120 s stale sweep; `src/auth/refresh-runner-lock.ts`)
  and skips the spawn while a fresh lock holds; the runner child releases on
  exit; lock-write failures degrade to an unguarded spawn (never block a
  refresh). (2) recovery de-race - `CookieSession.recover` awaits an in-flight
  rotation first (passive) and resolves the landed arm without opening a
  browser; when it must rotate, `RecoveryRung` drives the refresher under the
  distinct session name `recover-<profile>` (`rotatePsidts` gained an optional
  trailing session parameter, default `refresh-<profile>` unchanged). (3) the
  `waitForRotation` default ceiling rose 30 s -> 90 s (>= rotate budget + open
  margin). (4) `writeTextFileAtomic` (`src/infrastructure/io.ts`) retries the
  rename briefly on Windows EPERM/EACCES - the detached runner persisting a
  rotated jar races jar pollers, and a lost rename lost a completed rotation.
  (5) the recovery `rotated: false` terminal error now names the
  no-change-from-baseline condition and the server-side-signed-out diagnosis
  ("browser session appears signed out server-side. Run 'gemiterm auth'").
  Control field result: an unraced rotation took profile dhb-zeek from phantom
  (listChats = 0) to live (3 chats) in ~6 s - the mechanism is sound; these
  fixes remove the contention around it. Invariant coverage:
  `tests/auth-regression/invariant-rotation-single-flight.test.ts`
  (openspec/changes/fix-rotation-dead-end).

- **2026-08-18** — fix-5 keepalive fast-path baseline. The session-keepalive
  loop's no-op fast path was dead code: `tick()` (`src/auth/session-keepalive.ts`)
  recorded the *pre*-rotation disk PSIDTS as `lastObservedBaseline`, so after
  the loop's first successful rotation every 10-minute tick re-read a different
  on-disk value and spawned the headless browser forever (the skip scenario
  the `auth` spec describes was unreachable after rotation #1). The fix records
  the *post*-rotation PSIDTS as the baseline — read from the rotated jar
  (`findRoutableCookieValue(result.cookies, PSIDTS_COOKIE_NAME)`) with a
  post-rotation store re-read fallback when the refresher returns no jar —
  so an unchanged-and-fresh jar now skips the browser. No auth-behavior change
  beyond the keepalive tick's skip eligibility. Invariant coverage:
  `tests/auth-regression/invariant-keepalive-baseline.test.ts` + the RED/green
  cases in `tests/auth/session-keepalive.test.ts`
  (openspec/changes/fix-5-audit-remediations).

- **2026-08-18** — fix-6 classifier init-token value extraction. The session
  classifier used a substring scan on the init-token *names*
  (`INIT_TOKENS.some((t) => html.includes(t))`, `src/auth/session-classifier.ts:67`)
  to decide token presence. Gemini's signed-out init HTML still embeds the
  keys with empty values (e.g. `"cfb2h":""`), so a fully signed-out GET passed
  the substring check, advanced to the chats probe, and could come back `live`
  via the SDK's any-name cookie fallback. Field repro (DHBGAMING2,
  2026-08-18): profile `evs-diegohb` — whose persisted jar's `__Secure-1PSIDTS`
  existed only at the `.youtube.com` scope — reported `✓ live (23)` in
  `status --verbose` while `fetch` on the same jar was rejected by the
  validator. The classifier now extracts each required token's value with the
  ablation §6.2 regex (`/"<token>":\s*"(.*?)"/` for `SNlM0e`, `cfb2h`,
  `FdrFJe`) and requires **at least one** non-empty capture; an all-empty
  init GET classifies `dead` without consulting the chats probe (the previous
  SDK-fallback path is closed). `INIT_TOKENS` is removed; the constants
  module now exports `INIT_TOKEN_EXTRACTION` as a `{ token, pattern }[]`
  table, usable by future init-HTML consumers. **Visible `status` behavior
  change**: profiles previously misread as `live` (token-key present but
  value-extracted as empty — typically signed-out pages with leftover
  identity family, or jars whose routable PSIDTS scope no longer covers
  `gemini.google.com`) will now report `phantom` (if the chats probe returns
  0) or `dead` (if the init GET has no non-empty extracted value); this is
  the honest verdict, not a regression. Invariant coverage:
  `tests/auth-regression/invariant-classifier-token-values.test.ts` (new
  RED/green: signed-out-key fixture, one-non-empty fixture,
  whitespace-tolerated fixture) + updated fixtures in
  `tests/auth-regression/invariant-classifier-truth-table.test.ts` and
  `tests/auth/session-classifier.test.ts` (key-name fixtures → double-quoted
  value fixtures matching the regex shape)
  (openspec/changes/fix-6-classifier-token-extraction).

- **2026-08-18** — fix-7 capture gate routability. The capture gate
  (`CookieSession.waitForGate`, `src/auth/cookie-session.ts`) matched cookies
  by name only — `names.has(PSID) && names.has(PSIDTS)` — so a persistent
  Chromium profile that already carried a `.youtube.com`-scoped
  `__Secure-1PSIDTS` (a normal jar shape; see §2.1) satisfied the gate the
  instant the page loaded, before Gemini's page JS minted the
  `.google.com`-scoped sibling. `state-save` then snapshotted a youtube-only
  jar and `captureLogin` persisted it. Field repro (DHBGAMING2,
  2026-08-18, profile `evs-diegohb`): `auth --renew` printed "Session
  renewed… (36 cookies captured)" while the next `fetch -p evs-diegohb`
  was rejected by `CookieValidator.validate` with
  `Cookie __Secure-1PSIDTS … not routable … present scopes: [.youtube.com]`,
  and a renew/fetch loop persisted across renew attempts — the renew
  reported success while persisting a jar the CLI's own validator rejects,
  a self-inflicted A2.2 anti-pattern. (1) **Routable gate** —
  `waitForGate` now requires BOTH `__Secure-1PSID` and `__Secure-1PSIDTS`
  routable to `https://gemini.google.com` (RFC 6265
  domain/path/expiry via the existing `isRoutableTo` helper that
  `findRoutableCookieValue` and `CookieValidator.validate` already use);
  name-matching rows at other scopes no longer satisfy the gate. The loop
  also tracks whether the names were ever observed (regardless of
  routability) to select the typed error at the deadline: timeout with
  names observed but never routable → `LoginUnroutableError` (naming the
  observed scopes); timeout with names never observed →
  `LoginTimeoutError` (unchanged). (2) **Pre-save backstop** — the gate
  observing a routable pair does not guarantee the `state-save` snapshot
  is good (the gate reads `cookie-list`, the payload reads `state-save`:
  TOCTOU). Immediately before `saveFullJar`, `captureLogin` runs
  `CookieValidator.validate` on the filtered payload; on throw, `saveFullJar`
  is skipped and `captureLogin` rejects with `LoginUnroutableError` wrapping
  the validator's message. The pre-existing jar is preserved byte-for-byte
  on every path. (3) **CLI rendering** — the top-level handler in
  `src/cli/index.ts` recognizes `LoginUnroutableError` alongside
  `LoginCancelledError`: friendly info message, non-zero exit (vs. exit 0
  for the intentional-cancel path). The capture payload policy is
  unchanged: full jar, `filterToGeminiDomains`, never name-filtered; the
  gate gets stricter, the payload does not get narrower. **Accepted
  risk** (per user decision 2026-08-18): an account that legitimately sets
  PSID/PSIDTS only at the `.youtube.com` scope (not observed in any field
  jar or ablation, per §2.1) would become unrenewable — i.e. the gate's
  stricter scope requires Gemini to mint a `.google.com` row, which it
  does for every signed-in browser session we've observed. Invariant
  coverage: `tests/auth-regression/invariant-capture-integrity.test.ts`
  (new `capture gate routability (fix-7)` block: youtube-only PSID/PSIDTS
  never satisfies the gate; backstop rejects unroutable state-save with
  no persist; name-absent timeout still resolves as `LoginTimeoutError`)
  + gate-loop unit tests in `tests/auth/cookie-session.test.ts` +
  `AuthCommand` propagation test in `tests/integration/commands/auth.test.ts`
  (openspec/changes/fix-7-capture-gate-routability).

- **2026-08-18** — fix-8 stale-profile reachability. The rotation-await
  machinery (changes `await-detached-rotation-on-empty-list`,
  `extend-rotation-wait-to-read-commands`, `fix-rotation-dead-end`) was
  unreachable in exactly the situations it was built for — three live-only
  gates sat in front of it. Field repro (DHBGAMING2, 2026-08-18, three
  profiles, two stale): `fetch c_3a6ae1b615519a7f -p evs-diegohb` failed
  instantly at 05:55:48 while the profile's rotation was one arm away; the
  same user's plain `list` reported "3 of 3 profiles active" yet two stayed
  phantom all day; `continue c_3a6ae1b615519a7f` (owned by stale
  `evs-diegohb`) silently fell through to the default profile via the
  `activeProfiles.length <= 1` short-circuit that misfired because the
  gate's live-only membership shrank the candidate set; `fetch
  c_3c69396e3d6127a4` (default-client path, no `-p`) waited, the rotation
  observed at 12:37:30, the retry printed `No messages found.`, and the
  identical command 10s later (fresh process, fresh arm) rendered the full
  conversation. The facade was sound but the read paths bounced off
  live-only gates. Four changes close the gap: (1)
  `src/cli/utils/profile-resolution.ts` `resolveProfile` explicit-profile
  path arms the named profile (`ensureSession` — spawns a detached runner
  when the jar is stale), awaits an in-flight rotation (`waitForRotation`,
  bounded 90 s, stderr notice only), reclassifies once, and returns the
  profile when live; the unknown-profile check (name not in the configured
  set) still fails fast; non-live-after-wait surfaces a typed
  `AuthenticationError` carrying `{ profileName, sessionState }` so the
  calling commands can branch. `activeProfiles()` is unchanged — its
  health-only semantic is preserved everywhere else. (2) `findProfileForConversation`
  (`src/auth/cookie-session.ts`) now runs two passes: pass 1 unchanged
  (live profiles in `listProfiles()` order); pass 2 consults profiles that
  armed stale this invocation and whose detached rotation has landed, in
  `listProfiles()` order; live profiles keep priority. The method does not
  spawn, write, or block on profiles whose rotation has not landed —
  passive by contract. (3) `src/cli/utils/gemini-queries.ts` gains
  `listChatsOutcomes` (per-profile `{ profile, chats | error }[]`); the
  existing `listChatsForRequest` becomes a thin merge over it
  (byte-equivalent for unchanged scenarios). `list`'s await stage
  (`src/cli/commands/list-command.ts:new `awaitStaleOutcomes`) moves from
  the merged-empty trigger to a per-profile outcome check: any outcome
  with zero chats (or rejected) while its rotation is in flight triggers
  the wait and a re-query of just those profiles — live profiles are
  never re-queried, zero added latency. Stdout bytes for unchanged
  scenarios stay pinned (`tests/integration/commands/list.test.ts`).
  (4) `src/cli/index.ts` `getGeminiClient` now re-arms cheaply on every
  call (`ensureSession(defaultProfile)` — an in-process jar read, the same
  cost `forProfile` already pays per call) and reconstructs the
  `GeminiClientService` via `createDefaultClientCache`
  (`src/cli/utils/default-client-cache.ts`) when the armed
  `__Secure-1PSIDTS` differs from the value the cached instance was built
  with — so post-rotation retries (and any later default-path read in the
  same process) execute on refreshed credentials. Unchanged PSIDTS
  short-circuits to the cached instance (zero added latency, zero added
  init — design D2). One SDK init GET pays per rotation landing — exactly
  what the retry needs anyway. The explicit-profile recovery ladder
  (`src/cli/utils/recovery-offer.ts`) is wired into `fetch` and
  `continue`: on non-live after the wait, the command catches the typed
  `AuthenticationError`, calls the recovery confirm — interactive TTY
  accepts/rejects via the prompts facade (mirrors `list`'s
  NonInteractiveError / CancellationError handling); non-interactive
  rethrows the typed error so the CLI exits non-zero with the
  profile + state + `gemiterm auth --renew <name>` remediation — no
  silent default-profile fallback. `export`, `export-all`, and `delete`
  inherit the arm-and-await through `resolveProfile` without the new
  prompts (destructive commands stay lean); `delete`'s explicit-profile
  path also inherits the typed error. `export-all`'s fan-out remains
  construct-per-call via `forProfile`, so it was unaffected by gap 4.
  Invariant coverage:
  `tests/auth-regression/invariant-explicit-profile-arm-and-await.test.ts`,
  `tests/auth-regression/invariant-stale-owned-conversation.test.ts`,
  `tests/auth-regression/invariant-default-client-revalidation.test.ts`,
  mixed-liveness scenarios in
  `tests/integration/commands/list.test.ts`, recovery-ladder scenarios in
  `tests/integration/commands/fetch.test.ts` and
  `tests/integration/commands/continue.test.ts`, plus
  `tests/cli/utils/recovery-offer.test.ts` and the
  `listChatsOutcomes` tests in
  `tests/cli/utils/gemini-queries.test.ts`
  (openspec/changes/fix-8-stale-profile-reachability).

- **2026-08-18** — fix-8 review gap-3 (pass 2 cold-process unreachability).
  The fix-8 second pass of `findProfileForConversation`
  (`src/auth/cookie-session.ts`) consulted "profiles armed stale this
  invocation" — but `lastArm` is written only by `ensureSession`, and in a
  cold `fetch`/`continue` process without `-p` nothing arms the configured
  profiles before the method runs (`activeProfiles()` and the classifier
  load jars without arming). Every `waitForRotation` returned null, pass 2
  consulted no one, and the field scenario the change existed for
  (conversation owned only by a stale profile) stayed broken — the original
  invariant passed only because it pre-armed manually. After the pass-1
  miss, the method now arms each configured profile that has no arm record
  yet this invocation, in `listProfiles()` order, via `ensureSession`
  (reactive, arm-first D2: a pass-1 live-owner hit still observes zero
  added cost — the arming loop never runs). Arming a stale jar spawns the
  detached runner that backs the wait (single-flight guarded); a fresh jar
  is an in-process read; a jar that fails validation (`SessionValidationError`)
  or loading is skipped with a warn log without aborting the routing for
  the other profiles. Profiles are never re-armed (`!lastArm.has(name)`):
  a post-rotation `ensureSession` would record `stale:false` and wrongly
  exclude the profile from the wait, which must compare against the
  ORIGINAL stale-arm baseline. No cookie writes, no in-process browsers,
  capture/persistence untouched (domain-only policy). Invariant coverage:
  cold-invocation block in
  `tests/auth-regression/invariant-stale-owned-conversation.test.ts`
  (arms un-armed profiles itself and resolves the stale owner; pass-1 hit
  observes zero added cost; broken-jar profile skipped without aborting)
  (openspec/changes/fix-8-stale-profile-reachability).

- **2026-08-18** — fix-8 review: session-state vocabulary consolidated.
  `SessionState` (`"live" | "phantom" | "dead"`) now has a single source of
  truth in `src/core/types.ts`; `AuthenticationError.sessionState`
  (`src/core/errors.ts`) and `SessionProbeResult.state`
  (`src/auth/session-classifier.ts`) share the core type instead of
  re-declaring the union. Type-only change — capture, persistence, and
  rotation paths untouched. Drift-guarded by
  `tests/auth-regression/invariant-session-state-vocabulary.test.ts`.

- **2026-08-19** — mutation-canary D4 rebase: `capture-name-filter` rot.
  The fix-7 rework of `captureLogin` (`52895c5`) inserted the pre-save
  validation backstop between `filterToGeminiDomains` and `saveFullJar`
  (`src/auth/cookie-session.ts`), so the mutation patch's context lines no
  longer applied — the canary flagged it as ROT per design D4. The mutation
  was rebased onto the current capture path with the same historical bug
  shape (capture payload name-filtered to PSID/PSIDTS, violating the
  domain-only policy; detector:
  `tests/auth-regression/invariant-capture-integrity.test.ts`). Canary
  green again — all three mutations detected (suite RED). No production
  code changed; only the mutation patch and this entry.

- **2026-08-19** — CI flake in the rotation single-flight invariant
  (run 32223428823, ubuntu): the RecoveryRung session-name test generated
  a fresh jar via `freshFullJar()` both inside the `cookieStore.load` fake
  and again at assert-time, so a millisecond boundary between
  `recover()`-time and assertion-time shifted the `psidts-fresh-<epoch-ms>`
  suffix by 1. The test now hoists a single jar instance served by the
  load fake and read by the assertion, making the time-derived comparison
  deterministic (30/30 loop runs green; full suite 1055 pass / 2 skip /
  0 fail). No production change; the invariant still asserts the
  `recover-<profile>` session name, null propagation, and argument order.


- **2026-09-13** - transport-error hygiene on the client wrapper (issue #24).
  `GeminiClientService` moved `await this.init()` inside each method's
  try/catch (`src/services/gemini-client-wrapper.ts`) so init-path failures
  route through `translateError()` instead of leaking raw axios/llhttp parser
  errors, and `translateError()` gained an HPE_HEADER_OVERFLOW /
  UND_ERR_HEADERS_OVERFLOW / "Parse Error: Header overflow" branch that maps
  to `GeminiAPIError` with `.cause` preserved. Auth-error classification is
  untouched: `AuthError` is still checked first and matched by type, not
  message. Drift-guarded by
  `tests/auth-regression/invariant-transport-error-hygiene.test.ts`.

- **2026-09-14** - WSL Windows-interop playwright-cli guard (issue #27).
  Under WSL, `playwright-cli` can resolve via PATH interop to the WINDOWS
  install (`/mnt/c/...`). That binary accepts POSIX paths but re-resolves
  them against the current drive (`/tmp/x` -> `C:\tmp\x`), so the
  `cookieListFromState` state-save round-trip (rotation, capture) landed
  outside the WSL filesystem and every renew failed with the bare
  `readJsonFile failed ... ENOENT` while the valid jar accumulated under
  `C:\tmp`. The driver probe now rejects `/mnt/*`-resolved binaries when
  WSL is detected (`isWSL()` + `which -a` via injectable
  `wslDetector`/`binaryPathResolver` seams) and falls through to the
  `bunx @playwright/cli` strategy; if nothing distro-native remains it
  fails with an actionable interop message naming the fix (`npm i -g
  @playwright/cli` inside the distro). `cookieListFromState` read
  failures are classified: missing-file errors carry the ENOENT cause and
  the interop hint; invalid-JSON errors carry a distinct message. No
  argv changes to `openHeaded`/`openHeadless`/`stateSave`; capture,
  persistence, and rotation semantics untouched (domain-only policy).
   Invariant coverage: `tests/auth-regression/invariant-wsl-interop-guard.test.ts`
   (+ `tests/services/playwright-cli-driver.test.ts` classification tests).

- **2026-09-17** — rotation fails fast on signed-out browser. When the
  profile's browser-side session was signed out, `BrowserRefresher.rotatePsidts`
  (`src/auth/browser-refresher.ts`) opened the headless page anyway and burned
  the full 60s poll budget on a rotation that could never succeed: a
  signed-out cookie DB holds only anonymous cookies (~6: NID, _ga, COMPASS,
  ...) and zero auth cookies, so no PSIDTS change could ever appear. The
  runner then logged the generic "PSIDTS rotation timed out after 60000ms
  (no change from baseline)", misleading the user into retrying. The poll
  loop now observes both `__Secure-1PSIDTS` and `__Secure-1PSID` per poll
  (`pollPsidts` replaced by `pollAuthCookies`; routability via the existing
  `findRoutableCookieValue` — name-only presence is not enough) and, once
  the anonymous-only shape holds on 2 consecutive polls (1s apart — a
  single poll could race browser startup), throws the new typed
  `BrowserSignedOutError` (`src/core/errors.ts`) naming the profile and the
  remediation: `gemiterm auth <profile>`. `cookie-list` driver failures
  still never abort early — a failed poll is tolerated, never counts toward
  the streak, and leaves the current streak intact (a driver failure is no
  evidence the session is live), and the loop
  keeps tolerating them until the deadline; timeout semantics, session
  naming, and the full-jar persist path are unchanged (domain-only policy).
  The detached runner's error logging needed no change: `runRefresh`'s
  existing `err.message` warn surfaces the typed message verbatim. Field
  control (never-authed profile `diag-fix1`, 2026-09-17): before = 62s to
  the timeout line; after = 5.9s to the signed-out diagnosis. Invariant
  coverage: `tests/auth-regression/invariant-rotation-signed-out-fails-fast.test.ts`
  + signed-out fast-fail cases in `tests/auth/browser-refresher.test.ts`.

- **2026-09-17** - rotation wait observes runner completion instead of the
  fixed timeout. When the detached refresh-runner FAILED (e.g. browser
  session signed out - see the fails-fast entry above), the waiting CLI still
  burned the full 90s ceiling: `CookieSession.waitForRotation`
  (`src/auth/cookie-session.ts`) polls only the on-disk jar and the runner's
  outcome is invisible in-process, so the field symptom was the wait timing
  out with "detached rotation still in flight" AFTER the runner had already
  logged `rotated=false`, followed by a false "Session refresh still in
  progress" hint. The wait now also observes the cross-process signal that
  already exists: `refresh-runner.lock` (present + fresh => runner active;
  absent or older than the same 120s stale window => rotation concluded).
  New `makeRunnerLockObserver` (`src/auth/refresh-runner-lock.ts`) exposes
  the observation side of the lock; it never rejects and an observation
  failure reports active, so a blind spot keeps waiting instead of ending
  the wait on a guess. `waitForRotation` checks the lock alongside the jar
  poll with a startup grace - absence is trusted only once the lock has been
  observed at least once, or after 2 poll intervals (the spawning parent
  acquires the lock before spawn returns, but the spawn is fire-and-forget).
  On conclusion it logs "detached rotation concluded without a jar change",
  returns null immediately, and records the conclusion in the in-process arm
  record (lastArm bookkeeping), which keeps `rotationInFlight` - and the
  "still in progress" hint filter in `awaitRotationsWithNotice`, which
  filters on it - honest with zero caller changes. Design choice:
  `rotationInFlight` stays synchronous; an async lock-aware query would have
  migrated 4 sync call sites plus the mocked facade surfaces behind the
  byte-equivalence list tests for no additional behavior, because every
  `rotationInFlight` consumer immediately awaits the rotation and the wait
  now corrects the record the moment the lock proves conclusion. The seam is
  DI-only (`CookieSessionDeps.runnerLock`, default conservative
  assume-active so direct constructions keep the exact timeout behavior);
  `createCookieSession` wires the real observer. `waitForRotation` remains
  passive: no spawns, no writes beyond lastArm bookkeeping, never rejects.
  Invariant coverage: released/stale/fresh lock cases in
  `tests/auth-regression/invariant-await-rotation.test.ts` (+ unit cases in
  `tests/auth/rotation-wait-completion.test.ts`).

- **2026-09-17** - cross-OS browser access to auth profiles is blocked at the
  driver. The profile dir doubles as device identity (§4.3 device continuity)
  AND browser-side session storage, so it is bound to the OS browser that
  created it. Field evidence 2026-09-15/16: running the WSL (Linux) Chromium
  against profile dirs created by the Windows Chromium wiped the browser-side
  auth cookies (only anonymous cookies remained), so every subsequent rotation
  failed — exactly the anonymous-only shape of the anti-pattern above, but
  caused before any page even loaded. Users now separate OSes via per-OS
  config dirs (`.gemiterm-win` / `.gemiterm-wsl`), but nothing stopped one
  OS's browser from being pointed at the other OS's profiles again. The two
  browser-opening driver methods — `PlaywrightCliDriver.openHeaded`
  (capture) and `openHeadless` (rotation) — now enforce a per-profile
  OS-ownership marker (`browser-os.marker` inside the user-data dir; not a
  Chromium-managed filename) BEFORE any spawn: absent/unreadable/corrupt
  marker ⇒ claim the current platform and proceed (a claim-write failure
  logs and proceeds, same axiom as the refresh-runner lock — never brick a
  profile over a bad marker); marker matches `process.platform` ⇒ proceed
  byte-for-byte unchanged; marker names a different platform ⇒ the new typed
  `ProfileOsMismatchError` (`src/core/errors.ts`) naming the profile, both
  platforms, the hazard, and the remedy: point `GEMITERM_CONFIG_DIR` at a
  per-OS config dir (e.g. `./.gemiterm-wsl` under WSL) and run
  `gemiterm auth` there. Marker I/O goes through the `io.ts` helpers (no new
  path-mediation exemptions); the marker port is injectable
  (`PlaywrightCliDriverOptions.profileOsMarker`, default `FsProfileOsMarker`)
  with `platformDetector` as the platform seam. `list`/`fetch`/`status` never
  open a browser and are untouched; capture, persistence, and rotation
  semantics unchanged (domain-only policy). Real-environment cross-OS
  validation is owned by the integrator (both shells). Invariant coverage:
  `tests/auth-regression/invariant-cross-os-profile-guard.test.ts` (+ unit
  cases in `tests/services/playwright-cli-driver-os-guard.test.ts`).

- **2026-09-17** - missing browser system-dependencies are classified into an
  actionable message (issue #30). On Linux/WSL, after
  `install-browser` reported success, `gemiterm auth` (and rotation) failed at
  daemon startup with the raw playwright-cli stack trace
  ("Missing system dependencies required to run browser chrome-for-testing"
  buried mid-trace, `at createPersistentBrowser` etc.) — the browser binary
  was installed but its system libraries were not. `runCli`
  (`src/services/playwright-cli-driver.ts`) now recognizes that stderr
  signature (`isMissingDependenciesStderr`) and throws the typed
  `MissingBrowserDependenciesError`, whose message is a single remediation
  block naming both fixes — `sudo npx playwright install-deps
  chrome-for-testing` (system libraries) and `npx @playwright/cli
  install-browser --with-deps` (fresh-environment one-shot, verified in the
  issue) — with no daemon stack trace. Under WSL the message additionally
  directs the user to run the remediation inside the WSL distro shell and NOT
  from a Windows-mounted `/mnt/*` path (appended via the existing
  `wslDetector` seam; outside WSL the message is unchanged). Unrelated launch
  failures keep the
  raw `PlaywrightCliError`. Both browser-opening paths are covered
  (`openHeaded` capture, `openHeadless` rotation); capture, persistence, and
  rotation semantics unchanged (domain-only policy). Invariant coverage:
  `tests/auth-regression/invariant-missing-deps-guidance.test.ts`.

- **2026-09-17** - install-browser verifies system dependencies on Linux
  before declaring success (issue #31). A downloaded Chrome-for-Testing
  binary can still be unlaunchable when shared system libraries are missing,
  which until now only surfaced later as an `auth` failure. `install()`
  (`src/services/install-browser-service.ts`) now runs a headless
  launch-verification probe on Linux (non-Linux behaviour unchanged) and
  classifies the outcome with the issue #30 dep classifier
  (`isMissingDependenciesStderr`), reusing the canonical
  `MISSING_DEPS_REMEDIATION` exported from
  `src/services/playwright-cli-driver.ts` so both surfaces warn with the
  exact same text. When deps are missing it attempts
  `npx @playwright/cli install-browser --with-deps` automatically unless
  running as root/sudo (elevated-run guard; root never triggers the
  automatic install and is warned with the remediation instead). Capture,
  persistence, and rotation semantics unchanged (domain-only policy).
  Invariant coverage:
  `tests/auth-regression/invariant-install-browser-deps-verification.test.ts`.

- **2026-09-18** - playwright-cli invocation unified on `bunx @playwright/cli`
  (issue #31, supersedes the issue #27 WSL interop guard). Field incident:
  `gemiterm auth` resolved the globally installed `playwright-cli`, whose
  bundled playwright-core pinned chromium revision 1243, while `install-browser`
  (already bunx-based) had downloaded revision 1244 — auth failed with
  "Browser chrome-for-testing is not installed" for a revision nobody asked
  for. Root cause: two invocation paths resolving two different browser
  revisions. The driver now invokes the CLI exclusively as
  `bunx @playwright/cli` (`BunPlaywrightRunner`; probe is a single
  `bunx @playwright/cli --version` check with the same 5s timeout). The
  `direct` strategy, the `probeRunners` multi-candidate seam, and the
  `wslDetector`/`binaryPathResolver` (`which -a`) WSL interop guard are
  deleted — bunx resolves distro-natively under WSL, so the /mnt/* interop
  hazard is structurally unreachable. `PlaywrightStrategy`,
  `PlaywrightRunner.strategy`, and `path-utils.isWindowsInteropPath` are gone;
  `PlaywrightCliUnavailableError` and the probe warn message now point at
  bunx only. `cookieListFromState` read-failure classification keeps the
  ENOENT-vs-invalid-JSON distinction and `.cause`, minus the (now
  unreachable) interop hint; the missing-deps classification (issue #30) and
  its WSL distro hint are untouched (`wslDetector` remains solely as that
  message seam). No argv changes to `openHeaded`/`openHeadless`/`stateSave`;
  capture, persistence, and rotation semantics unchanged (domain-only
  policy). Invariant coverage:
  `tests/auth-regression/invariant-bunx-only-invocation.test.ts` (replaces
  the deleted `invariant-wsl-interop-guard.test.ts`).
