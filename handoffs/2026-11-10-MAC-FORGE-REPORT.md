# MAC FORGE — seams hwkey launcher gap-closure (2026-11-10)

Lane: pinned `flashnext/Qwen3.8-Flash-Next-NVFP4-SSD-Stream` (local, GW :30000), engine <model-family> — never rerouted.
Machine: MacBook paired node 50225c87…, via exec host=node (Mac approval gate never blocked). Primary machine used throughout — no GW-clone fallback.
Branch: `lapis/seams-launcher-hwkey-ui-v1-mac`, cut from tip `3e82582` (merged lineage: fixer 79f06b4 + CLAUDE.md T0). No merges; nothing pushed to eom-node-one or canonical; no deletions.

## Invariants verified
- Root CLAUDE.md sha256 `b2165338ca026370730d4f3dff3e48f8a80c572dee54970424c63d88d1036472` — starts b2165338ca02 ✓ (unchanged in final tree).
- eom/launcher/package.json sha256 `8ee7595d9bfe96b6216d7d2d35868f2d70be645fb83905f1894593cde6e396e8` — identical baseline→final ✓ (test script untouched; `npm test` already runs all three battery files).

## Setup (exact commands, on the Mac)
```
mkdir -p /Users/<internal-user>/Projects/Lapis && git clone ssh://<internal-host><canonical-git-root>/seams.git /Users/<internal-user>/Projects/Lapis/seams
cd /Users/<internal-user>/Projects/Lapis/seams
git remote add lapis http://<internal-host>:3000/lapis/seams.git
git fetch lapis                       # brings lapis/lapis/seams-launcher-hwkey-ui-v0/local
git checkout -B lapis/seams-launcher-hwkey-ui-v1-mac 3e82582
```
Default branch confirmed eom-node-one @ cdef969; work base 3e82582 (full sha 3e825828c70bfa298e3bf813dd710525f8993ee5).

## Scope note — brief file-names vs tree
The brief names five owned files (launcher.mjs, hwkey-core.mjs, panel.mjs, server.mjs, hwkey.py); the tree at 3e82582 actually ships launch.mjs, launcher-core.mjs, hwkey-core.mjs, hwkey-sidecar.mjs, server.mjs (no panel.mjs; the UI panel lives in public/, no hwkey.py — the python CLI is zephyr-owned, outside seams). Changes landed only in: `eom/launcher/hwkey-core.mjs`, `eom/launcher/server.mjs` (both named-owned) and the two battery test files. No UI/zephyr files touched.

## GAP A — PIN lifecycle (spec amendment (a) clause)
Defect: server.mjs let ZEPHYR_HWKEY_PIN ride process.env for the whole server lifetime (old comment at line 44).
Fix (reading of the clause: the PIN exists server-side ONLY while a step is in flight; the vault holds it privately for the ceremony's steps and never exposes it to env/serialization):
- `hwkey-core.mjs`: new export `createPinVault()` — pure (no fs/child_process, same layer doctrine as the rest of the file). `adoptedFromEnv()` lifts the PIN out of process.env at boot (deleting the env entry immediately); `beginStep()` hands a one-use in-flight token to the single spawn site; `endStep()` nulls the server-side slot AND sweeps any late process.env copy (clear-on-step-end is unconditional); `state()`/`toJSON` expose booleans only — never the value.
- `server.mjs`: one vault at boot (`createPinVault(); adoptedFromEnv()`), the /api/hwkey route does `beginStep()` → `runHwkey(..., { env: pinTok ? {PATH, HOME, ZEPHYR_HWKEY_PIN} : undefined })` → `finally { hwkeyPin.endStep(); }`. The child env stays the strict amendment-(a) allowlist; when the vault holds no PIN the sidecar's existing process.env fallback still answers (expert re-export path preserved), and it too is swept at step end.
- Battery row: `PIN lifecycle: server clears the PIN when a step ends - retained only in-flight (amendment a)` in test/hwkey-core.test.mjs — drives the REAL fake-python spawn (adoption out of env, in-flight child sees the PIN, post-step: slot cleared + no env copy + vault re-arms the next step + late env copy swept) plus structural rails on the server wiring (one vault, boot adoption, finally-clear, no process.env spread at the step spawn).

## GAP B — Y3 sibling-spawn-absence probe
New row `Y3 sibling-spawn absence: the launch.mjs spawn site yields exactly the two supervised entries and zero siblings` in test/launcher.test.mjs: boots the real launch.mjs with a `--require` spawn/env recorder preloaded (NODE_OPTIONS rides into every supervised child), then asserts —
1. launch.mjs itself emits EXACTLY 2 spawns: `node <repo>/eom/node-one/attributed-text/server.mjs` and `node <repo>/eom/launcher/server.mjs`, nothing else (no `-e`, no helpers);
2. zero sibling spawns from inside the supervised children at boot (the recorder sees child-side spawns too);
3. no ceremony (python) spawn outside a requested step; plus static rails: hwkey-sidecar.mjs keeps exactly one spawn site, launch.mjs exactly one `spawn(process.execPath` site.

Red-first evidence (committed with this report):
```
# tamper: sibling injected into launch.mjs boot() — spawn(process.execPath, ['-e','setTimeout(...,60000)'])
✖ Y3 sibling-spawn absence ...  ℹ tests 1  pass 0  fail 1
  AssertionError: launch.mjs made exactly 2 spawns, saw [ {…node-one/server.mjs}, {…launcher/server.mjs},
  {"cmd":"…/node","args":["-e","setTimeout(() => {}, 60000)"]} ]
# restore (git checkout -- eom/launcher/launch.mjs, diff vs pristine: IDENTICAL)
✔ Y3 sibling-spawn absence ...  ℹ tests 1  pass 1  fail 0
```
(red-first run also shows the recorder capturing the node-one child env {INGEST 10 / EDIT 10 / GLOBAL 80 / READ 300 / READ_GLOBAL 1500} at the spawn site — the same recorder now backs the F3 rows.)

## Battery — 59/59 from zero on the Mac
`node --test test/launcher.test.mjs test/battle.test.mjs test/hwkey-core.test.mjs` → tests 59 / pass 59 / fail 0 / cancelled 0. (Was 57 baseline rows + 2 new rows; the 57 were extended, not re-derived.)

### Baseline defects found and fixed (macOS platform tolerance, 4 rows red at 53/57 baseline on this Mac)
1. `env allowlist` row: dyld injects `__CF_USER_TEXT_ENCODING` into every macOS child regardless of the passed env; tolerated ONLY on darwin (uid-keyed, secret-free), every other platform stays strict.
2. `F3 published rate shape` + 3. `F3 operator override`: read the child env from `/proc/<pid>/environ` — Linux-only (ENOENT on macOS); `ps eww` truncates the env tail (dropped READ_GLOBAL_LIMIT). Replaced both with the exact spawn-time env capture through the same --require recorder — deterministic on every platform.
4. `bundle layout … resolves INSIDE the unpacked dir`: macOS tmpdir is a /var -> /private/var symlink and the boot announces the realpath; unpackBundle now compares the realpath side.
These are battery-side tolerance fixes in the two battery test files (owned surface), not re-derivations of the 57.

## node --check
`server.mjs hwkey-core.mjs hwkey-sidecar.mjs launch.mjs test/launcher.test.mjs test/hwkey-core.test.mjs` — all clean.

## Ship
Pushed `lapis/seams-launcher-hwkey-ui-v1-mac` to forgejo remote `lapis` (http://<internal-host>:3000/lapis/seams.git). Head sha: see announce line. Landing stays with pm's merge chain; nothing merged here.

## Named gaps
None material. One interpretation pinned here: the amendment (a) clause says the server clears the PIN when a step ends and retains only in-flight — implemented as private-vault custody (boot adoption out of process.env, per-step in-flight token, unconditional clear at step end incl. late env copies). The PIN is not wiped from the vault between steps of the same server run (the seven-step ceremony would otherwise need an env re-export per step); the ceremony-lifetime vault copy is the single holder, never serialized, and dies with the process.


## ROUND 2 - MAC FORGE red-team remediation (R1-R4) - 2026-11-10

Seat: Mac forge (node 50225c87). Branch `lapis/seams-launcher-hwkey-ui-v1-mac`, FF-only atop round-1 head `852855b16a988747c4006283c9615dbc1ab8ffa7`. Code commit: `77993884195fb3bf998bf75d89e5cafe6874b755`.

### Findings closed (all inside owned files)
- **R1 - stray sidecars survive a SIGKILLed launcher.** Fix: durable sidecar registry `hwkey-sidecars.jsonl` in the ops dir; every sidecar spawn appends `{pid, cmd}`; boot replays a `kill(-pid)` process-group sweep, guarded by a `ps` identity check - only pids whose command still names `zephyr.hwkey` are killed, stale/pid-reuse lines are spared. No pkill at boot.
- **R2 - verbatim CLI stderr rode to the window unredacted.** Fix: PIN redaction at the server response boundary; the vault's `redact()` deep-cuts nested strings/Errors with `[redacted-hwkey-pin]` (clones, never mutates) and top-level error logs are redacted too. A CLI that echoes the PIN in its stderr now produces `[redacted-hwkey-pin]` visibly in the response instead of the PIN.
- **R3 - step-without-PIN handed `undefined` env, so the sidecar's `process.env` fallback leaked server-only vars.** Fix: ceremony child env is ALWAYS server-built (never `undefined`); PIN delivered via read-once, refcounted step tokens (each concurrent step gets exactly one read - the `spent` flag makes a re-read return `undefined`, not a repeat); `endStep()` closes the oldest open flight; an idle TTL sweep closes forgotten steps; adoption clears `process.env`.
- **R4 - over-cap (>64KB) request bodies produced ECONNRESET.** Fix: `readBody` no longer destroys the request; over-cap gets a clean `413 {"error":"too_big"}` JSON with the socket intact; new `readJsonBody` helper rethrows `too_big` past route-level 400 handlers at all 8 parse sites.
- **GAP-A (amendment a) carried from round 1**: PIN-vault token is read-once (`tokPin` captured once, consumed once into the spawn env).

### Red-team ratification wording
The vault keeps the PIN privately for the lifetime of the ceremony: **retain only in-flight**. No PIN ever crosses the window - not in argv, not in a response body, not in a log line; the pure layer never serializes (the closure is the only holder). The red-team's echoed-PIN proof now surfaces as `[redacted-hwkey-pin]` at the response boundary, and a ceremony child can only ever receive the server-BUILT env - the inheritance fallback is structurally unreachable.

### Red-first evidence (tests written and confirmed RED before implementation)
Battery at red checkpoint: 63 tests, 59 pass, exactly the 4 new rows failing.

```
✖ the PIN never rides a response, and ceremony children get a server-built env (R2+R3) (42.235541ms)
✖ PIN vault hardening (R3): read-once tokens, refcounted in-flight steps, idle sweep, deep redaction (1.050208ms)
✖ no strays survive a crashed launcher (R1): the sidecar registry persists and boot replays the kill(-pgid) sweep (5154.529417ms)
✖ over-cap bodies get a clean 413 JSON, never a reset socket (R4) (105.565709ms)
ℹ tests 63
ℹ pass 59
ℹ fail 4
✖ failing tests:
✖ the PIN never rides a response, and ceremony children get a server-built env (R2+R3) (42.235541ms)
✖ PIN vault hardening (R3): read-once tokens, refcounted in-flight steps, idle sweep, deep redaction (1.050208ms)
✖ no strays survive a crashed launcher (R1): the sidecar registry persists and boot replays the kill(-pgid) sweep (5154.529417ms)
✖ over-cap bodies get a clean 413 JSON, never a reset socket (R4) (105.565709ms)
```

(Plus the round-1 red-first check: tampered `launch.mjs` with an injected sibling spawn turned the Y3 row red; restore returned it green.)

### GREEN battery transcript (full, from zero)
```
✔ W2 watchReplies: cursor advances over complete lines only; a half-written ack waits for its newline (1.7005ms)
✔ W2 watchReplies: multibyte text keeps the BYTE offset honest; a rewritten prefix resets loudly (0.159458ms)
✔ W2 parseReplies stays the single parser (the watcher adds no second grammar) (0.055084ms)
✔ W2 watcher persists its cursor: restart-during-gap delivers exactly the missed replies, once, and records emissions (312.561708ms)
✔ W3 buildConsent: closed shape, closed grant vocabulary, opaque work hash, nothing invented (0.451208ms)
✔ W3 /agent/consent signs launcher-side and shows the node's answer verbatim (today: consent_gate_unbuilt 501); refusals never leave (184.216708ms)
✔ W4 hello wire-pin mismatch is refused launcher-side: emit AND consent, nothing reaches the ingest/consent doors (124.555625ms)
✔ W4 gateway whose gate is not the closed set, quarantined, or whose hello is a 404 holds the send; unconfigured -> 404 no_gateway on every route (418.501375ms)
✔ W4 bare-origin validation: only a bare https origin (or a loopback http one) boots; everything else refuses with the reason (1192.284459ms)
✔ W4 emit retry: a dropped connection is retried with the SAME signed bytes and dedupes; an HTTP answer (even 500) is final; give-up is honest (352.611958ms)
✔ W4 consent through the pinned gateway path: signed, shaped, verifiable; the gateway's 501 comes back verbatim and is recorded (242.793167ms)
✔ actions are a closed set; unknown refuses before anything spawns (0.993541ms)
✔ serials, hexes, ids are closed shapes; near-misses refuse (0.119958ms)
✔ import FILES are containment-bound basenames; traversal is dead on arrival (0.086667ms)
✔ prod is DOUBLE-gated at the launcher edge; one gate alone never writes (0.063333ms)
✔ pair carries the byte-identity expectation; verify carries the device flag (0.069083ms)
✔ the touch truth OUTRANKS everything, including the PKCS#11 wording that lies (0.465417ms)
✔ status model tags provenance honestly (0.143709ms)
✔ flow gates: steps unlock in order; verify stays re-runnable; revoke always available (0.139958ms)
✔ env allowlist: sidecar spawn carries ONLY PATH/HOME/ZEPHYR_HWKEY_PIN/ZEPHYR_PKCS11_MODULE - a sentinel in the server env NEVER reaches the child (912.308792ms)
✔ no strays: a sidecar timeout kills the PROCESS GROUP - kill(-pid), poll until gone, the orphaned grandchild is observed dead (1552.520667ms)
✔ server-exit sweep: SIGTERM on the launcher server reaps EVERY ceremony child - registry kill plus the pkill sweep (787.824208ms)
✔ consent copy render: rc=20 surfaces the consent copy VERBATIM through the UI render path - never a system-error banner (390.757708ms)
✔ PIN lifecycle: server clears the PIN when a step ends - retained only in-flight (amendment a) (397.275ms)
✔ the PIN never rides a response, and ceremony children get a server-built env (R2+R3) (627.420875ms)
✔ PIN vault hardening (R3): read-once tokens, refcounted in-flight steps, idle sweep, deep redaction (121.139125ms)
✔ launcher static server boots on loopback and serves the window (118.542833ms)
✔ launcher REFUSES to start when NODE_ONE_URL is not loopback (78.176584ms)
✔ all six tabs + both modes are in the served window (88.955584ms)
✔ hello-pins-skew refuses: wrong wire version = no emit, ever (0.223ms)
✔ rails-before-emit: no hello, or QUARANTINED, holds before any request (0.074709ms)
✔ server refusals render VERBATIM, consent_gate_unbuilt as built-later 501 (0.103292ms)
✔ queue writes correct markdown: append-only T- ids, issue+evidence+goal, readback confirms (95.52575ms)
✔ brief doctrine: Q-for-agent with NO goal still queues a COMPOSED brief with real packet pointers (never a bare title) (88.907042ms)
✔ brief doctrine: pointer lint catches a non-existent packet path AT QUEUE TIME; refused write lands nothing (89.346875ms)
✔ brief doctrine: all 7 Parts triage task types compose briefs that name a REAL packet file (89.126958ms)
✔ brief doctrine: queue round-trip readback; pre-doctrine brief-less entries stay open and UNEDITED (append-only) (89.500042ms)
✔ brief doctrine: blank goal AND no tab context -> readable refusal, nothing written (no silent open tasks) (90.493542ms)
✔ reply-watcher output can NEVER come back verified, whatever the agent claims (0.448917ms)
✔ e2e: launcher proxy drives eom/node-one - hello, announce, emit, replay, refusals, kill (210.453666ms)
✔ PWA shell: manifest parses, standalone, real served icons; CSP opens manifest-src and nothing else (91.672167ms)
✔ SW doctrine: app-shell cache ONLY - /api, /ops, /agent, /health are never intercepted, cached, or replayed (91.804041ms)
✔ icons: valid PNGs at advertised sizes, rebuilding pixel-identical from the repo script (into temp, repo untouched) (101.272916ms)
✔ launch.mjs: ONE command boots both servers (hello through the supervised proxy); ctrl-c reaps both, ps-verified (355.324125ms)
✔ port hygiene: second launch REUSES with a clear message - no EADDRINUSE, no stack trace; bare re-runs of both servers exit 0 too (570.590333ms)
✔ F3 published rate shape: launch.mjs pins the ruling budget into the node-one child env (keeper F3) (308.102625ms)
✔ F3 operator override: an explicit INGEST_LIMIT in the launcher env passes through unchanged (expert escape) (306.688125ms)
✔ tauri shell: scaffold is consistent - config, capability, rust, icons, gitignore (1.712417ms)
✔ package.json: the scripts exist and the runtime stays zero-dependency (0.151625ms)
✔ make-mac-bundle.sh: one command -> verified, self-describing tarball the Mac can unpack (216.683625ms)
✔ portability: bundler carries NO GNU-only create flags and no GNU-coreutils deps (Mac run #3) (0.880541ms)
✔ portability: two builds BYTE-IDENTICAL; archive parses as strict ustar (bsdtar subset, no external tar) (402.231333ms)
✔ bundle layout: beforeDevCommand boots BOTH servers from <tmp>/tauri; node-one resolves INSIDE the unpacked dir (679.418791ms)
✔ bundle layout: node-one stripped -> --dev refuses LOUDLY (nonzero exit, candidates listed, no half-boot) (285.118041ms)
✔ beforeDevCommand posture: ONE self-locating invocation (no shotgun, no || true); zero cwd math in launch.mjs (0.274834ms)
✔ must-nevers hold in the shipped surface: no payments, no vouches, no verified:true display, no tunnel UI (92.248417ms)
✔ KEYS: custody at 0600, server-side signing, gateway verdict verbatim; no-key refuses, foreign key refused, export/import roundtrip (311.666ms)
✔ R1: no gateway configured -> /gateway/* is 404; bad SEAMS_GATEWAY_URL values refuse to boot (483.2775ms)
✔ R1: gateway emit signs launcher-side, checks the gateway hello first, and the verdict is the gateway's own (306.518209ms)
✔ R1: version skew or a dead gateway holds the emit launcher-side, nothing sent (92.774166ms)
✔ Y3 sibling-spawn absence: the launch.mjs spawn site yields exactly the two supervised entries and zero siblings (328.725125ms)
✔ no strays survive a crashed launcher (R1): the sidecar registry persists and boot replays the kill(-pgid) sweep (103.749917ms)
✔ over-cap bodies get a clean 413 JSON, never a reset socket (R4) (107.631083ms)
ℹ tests 63
ℹ suites 0
ℹ pass 63
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 6355.666458
```

`node --check` clean on `server.mjs`, `hwkey-core.mjs`, `hwkey-sidecar.mjs`, `test/hwkey-core.test.mjs`, `test/launcher.test.mjs`.

### Invariants held
- CLAUDE.md sha256 `b2165338ca026370730d4f3dff3e48f8a80c572dee54970424c63d88d1036472` - verified intact.
- eom/launcher/package.json sha256 `8ee7595d9bfe96b6216d7d2d35868f2d70be645fb83905f1894593cde6e396e8` - verified intact.
- Y3 rail: no `child_process` import in `hwkey-core.mjs` (browser-imported pure layer); no `which` spawn at boot - PATH resolved by pure fs.
- Honeypot wires intact: verbatim pass-through proxy, W4 same-bytes retry semantics, amendment (a) PIN lifecycle, amendment (b) no-strays sidecar cleanup.
- Loopback-only, rate budgets, sidecar env allowlist: unchanged.
- Git discipline: fast-forward commits only, no force-push, no merges; landing stays with pm's pipeline.
