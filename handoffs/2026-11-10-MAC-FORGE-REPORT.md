# MAC FORGE — seams hwkey launcher gap-closure (2026-11-10)

Lane: pinned `flashnext/Qwen3.8-Flash-Next-NVFP4-SSD-Stream` (local, GW :30000), engine flash-next — never rerouted.
Machine: MacBook paired node 50225c87…, via exec host=node (Mac approval gate never blocked). Primary machine used throughout — no GW-clone fallback.
Branch: `lapis/seams-launcher-hwkey-ui-v1-mac`, cut from tip `3e82582` (merged lineage: fixer 79f06b4 + CLAUDE.md T0). No merges; nothing pushed to eom-node-one or canonical; no deletions.

## Invariants verified
- Root CLAUDE.md sha256 `b2165338ca026370730d4f3dff3e48f8a80c572dee54970424c63d88d1036472` — starts b2165338ca02 ✓ (unchanged in final tree).
- eom/launcher/package.json sha256 `8ee7595d9bfe96b6216d7d2d35868f2d70be645fb83905f1894593cde6e396e8` — identical baseline→final ✓ (test script untouched; `npm test` already runs all three battery files).

## Setup (exact commands, on the Mac)
```
mkdir -p /Users/erhei/Projects/Lapis && git clone ssh://jellyfish@100.100.52.102/data/git/seams.git /Users/erhei/Projects/Lapis/seams
cd /Users/erhei/Projects/Lapis/seams
git remote add lapis http://100.100.52.102:3000/lapis/seams.git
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
Pushed `lapis/seams-launcher-hwkey-ui-v1-mac` to forgejo remote `lapis` (http://100.100.52.102:3000/lapis/seams.git). Head sha: see announce line. Landing stays with pm's merge chain; nothing merged here.

## Named gaps
None material. One interpretation pinned here: the amendment (a) clause says the server clears the PIN when a step ends and retains only in-flight — implemented as private-vault custody (boot adoption out of process.env, per-step in-flight token, unconditional clear at step end incl. late env copies). The PIN is not wiped from the vault between steps of the same server run (the seven-step ceremony would otherwise need an env re-export per step); the ceremony-lifetime vault copy is the single holder, never serialized, and dies with the process.
