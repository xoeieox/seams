# AGENTS.md - seams (agent-instructions file; renamed from CLAUDE.md per owner ruling 2026-12-04)

## What this repo is
Seams - the EoM node-one product surface and its launcher. Canonical bare repo: <canonical-git-root>/seams.git; working clone: <canonical-git-root>/seams-working. Launcher lives at eom/launcher: node server (server.mjs, zero-deps by convention), browser bundle (public/app.js), pure validation cores (hwkey-core.mjs, browser-safe, shared by UI/server/tests), one Python-spawn site (hwkey-sidecar.mjs), npm test battery (test/*.test.mjs).

## Invariants (hardware-key surface, rulings 2026-11-09, carried from the CLAUDE.md file this replaced)
- The launcher drives the YubiKey PIV slot-9a custody ceremony via the zephyr hwkey CLI (`python -m zephyr.hwkey`, --json). The launcher NEVER generates keys, NEVER computes custody hashes, NEVER stores the PIN between ceremony steps, and shows the operator raw/verbatim CLI output beside its own interpretation.
- PIN/PUK: never in the UI window, any argv element, logs, or request bodies of any process including vendor descendants. PIN arrives via the sidecar env (allowlist: PATH, HOME, ZEPHYR_HWKEY_PIN, ZEPHYR_PKCS11_MODULE) and is cleared when the step ends; PUK exists only inside explicit rotation flows.
- Slot 9a only. Node-key rails (ykman 9d/9e) are untouchable: no code path may target them.
- Every registry/PIV write is dry-run unless the prod double-gate holds at the edge AND the CLI re-guards independently.
- No software fallback: register requires on-device proof and a software root that is pinned AND active. A populated 9a is never re-provisioned; rotation = revoke then explicit ceremony.
- Touch-required is truth, not an error: render as touch truth with verbatim CLI words always shown.
- Launcher version stays 0.1.0 until the first GitHub release on xoeieox/seams.

## Pipeline contract
PM is not a worker: code reaches main via worker -> PR -> review -> procedural-merge landing (Y1 author evidence, Y2 independent verifier on a different seat, Y3 logged battery vs baseline, anchor tag before land, ledger line to <canonical-room>/systems/merge-ledger.jsonl, outcome announce). Branch names: lapis/<tid>/<desc> for shaped dispatches. CLI contract with zephyr (pinned): hw_signer.py --require-touch/--serial, hwkey.py --json, exit codes 0/2/4.

## Tests
npm test from eom/launcher must be green before any PR (current baseline claim: 53/53 - re-measure, never restate the claim). UI-touch-sensitive rows need Playwright only when explicitly asked for.
