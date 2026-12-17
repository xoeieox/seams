# eom/expert-wire - Seams Expert Wire v0

Epic `ptw`. Spec: `/home/<internal-user>/openclaw-workspace/seams-memdb-unification-2026-12-14/SPEC-wire.md`
(build order §12, placement/go-live §11). Rides the write-path leg
(`/home/<internal-user>/kyma-builds/seams-writepath`, T1-T10) and the bundled ceremony path
(`decision/seams-wire-ceremony-d1-d3-confirmed-2026-12-14`).

## Components

| leg | tick | file | what |
|-----|------|------|------|
| A | o6e | `bin/expert_ceremony.py` | ed25519 expert-face keygen (BRIX, mode 600, never mirrored), node-one registry registration under a name, fingerprint pin (`config/expert-key-pin.json`), attest field set registered kind-1004 pattern (kind 1005) |
| C | hle | `bin/seams_attest.py` + `bin/attest_core.py` | attest-row write path day one (no D3 grandfather); six-field envelope + validator; supersession-per-question-hash (appends never rewrite); WITHHELD-as-row; binding-unproven always; answer-artifact pointer {home,sha256}; lease/owner-map/owner-plane-exit-3/gate-events from the T1-T10 leg |
| B | 7pf | `bin/reach_server.py` + `bin/keeper_answer.py` | request\|reply minimal handler, fresh loopback port 18083, 4KB cap, 5s synth timeout, per-IP token bucket, bounded queue 503-on-full; keeper lane reads the corpus index (mem.db FTS); ask-time notice |
| D | fyg | `bin/pin_publisher.py` | chain-head pin (entry n + chain.hash, never whole-file); range = public projection shipped as named config (`config/pin-range.json`, R10 ruling) |
| E | 6kf | `bin/seams_fyi_relay.py` | derived read-only view, never a store; parity receipt (D5 pattern); projection rule (§8.2); chain order (§8.3); binding marker visible-in-feed (R9); about-line (§8.5) |
| F | ith | `bin/dogfood_cycle.py` | one real question -> keeper answer -> attest row -> pin -> view + independent recompute -> supersession re-ask; gate: row sig-verifies, pin recomputes, view provably derived |
| G | k1p | (ops seat) | ten-item §11.6 checklist gates the public endpoint; hooks wired here: unit templates below, probe-target note, pin-range config |

## Laws (spec is source of truth)

attest rows take the wrapper write path day one; pointers-never-bytes in rows;
fail-closed visibility default less-public; no-scrape-seeding; no backfill;
supersession-per-question-hash appends never rewrite; signature-verifiable wording
only (recompute-verifiable is unshipped - every row carries `binding-unproven`);
binding-unproven renders visible-in-feed; every public fire stages under the
owner-key gate - NOTHING public fires without Erah word plus the G checklist;
no raw corpus bytes in rows; new unit, fresh port 18083, never seams-origin-18080.

## Run

    python3 tests/test_expert_wire.py                     # battery (14 tests)
    python3 bin/dogfood_cycle.py --question "<real ask>"  # F cycle + receipt

Dogfood artifacts (ledger, keys, answers, pin, parity) live under `dogfood/`
(gitignored); receipts commit under `receipts/`.

## G hooks (ops seat preps k1p; wired here, not installed)

- New unit per R18 (`lapis-expert.service` untouched): expert-face unit + seams.fyi
  relay origin unit, both `MemoryMax`/`CPUMax`/`TasksMax`, disabled + dark flag
  (§11.5 step 1). Unit templates: `deploy/`.
- Probe: extend `SEAMS_PROBE_TARGETS` in the leg1-origin-probe cron to 18083
  (read-only) BEFORE dogfood (§11.5 step 2).
- Relay origin port 18084 (next free after 18083); CF-fronted, origin BRIX
  read-only (§11.1). No public bind on either host.
- Kill-switch runbook line: stop `cloudflared-seams` or pull the ingress.
