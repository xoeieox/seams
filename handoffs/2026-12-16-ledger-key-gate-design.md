# Design note — ledger-key gate on Seams Expert /api/ask

Date: 2026-12-16 · Author: neo (Lab/OpenClaw) · Epic: `04c` (ticks registry `.tick/`)
Chain: light-review `0sy` → work `v3n` → review `1r8` (dependency-enforced frontier)

## Purpose

Gate the Seams Expert `/api/ask` endpoint on **ledger-key membership with
signature-over-request proof**. Today `/api/ask` answers anyone who clears the
per-IP bucket; after this change it answers only depositors, and a bare request
is rejected, not silently dropped.

## Current state (live code, main @ bd15f74)

- Face unit: `eom/expert-wire/bin/reach_server.py`, binds 127.0.0.1:18083,
  fronted by CF tunnel `seams-node-one` (expert.seams.fyi → 18083;
  mem `infra/seams-expert-public-reach-2026-12-15`).
- `do_POST /api/ask` (~L181): 4KB body cap → per-IP token bucket `allow(ip)`
  (~L46, 10 tokens, 1.0/s refill) → queue bound 32 (503-on-full) → ~5s synth →
  attest append. A dropped ask produces no row (no-scrape-seeding).
- Ledger: SQLite at `EXPERT_WIRE_LEDGER` (default `../dogfood/ledger.db`),
  already bootstrapped (mem `session-close/unlabeled-cbcf292b-2026-12-14`).
- Signing primitives: `eom/expert-wire/bin/attest_core.py` — `sign_body`,
  `pub_b64_of`, `load_priv`, `question_hash`. The expert key already signs
  replies; the gate adds asker-side signatures.
- Zone layer: CF rule `seams-fyi-per-ip-30-10s` (30 req / 10 s per IP).

## Gate design

### Request shape

```json
{
  "question": "...",
  "opt_out": false,
  "key": "key:ed25519:<pub-b64>",
  "sig": "<ed25519 signature over the canonical request payload>"
}
```

The signature is taken over the **canonical request payload** (question,
opt_out, ts, key) — signature-over-request, not bare key presentation. The
face verifies, in order:

1. **Shape** — `key` + `sig` present and well-formed. Missing → `400
   {"error":"bare_request"}`. A bare request is rejected, never dropped.
2. **Ledger membership** — resolve `key` against the Seams ledger by
   depositor key / pointer hash. Not found → `402 {"error":"deposit_first",
   "hint":"deposit a key to be admitted"}`. Explicit reject, distinct from
   throttling and from the silent no-row drop path.
3. **Signature** — verify `sig` over the canonical payload with the ledger's
   public key for that depositor. Mismatch → `403 {"error":"bad_signature"}`.
4. **Then** the existing per-IP bucket and queue admission run unchanged.

Only after all three gates does the ask enter the existing synth/attest path.

### Failure modes

- **Ledger lookup failure / BRIX outage** → `503 {"error":"ledger_unavailable"}`
  HARD BLOCK. **No fail-forward**: an unverifiable key is never admitted by
  default (11-30 council ruling). The bucket and CF rule keep shedding load
  meanwhile.
- Ledger down is distinguished from key-absent: the former is infra (503,
  retryable), the latter is policy (402, deposit first).

### Stacking, not replacing

The gate sits **on top of** the per-IP token bucket (`allow(ip)`) and the CF
zone rule `seams-fyi-per-ip-30-10s`. Neither is loosened: a keyed depositor
still pays the per-IP bucket cost, and the zone rule still sheds anonymous
flood before the face sees it.

### Bootstrap seed set

Day one the ledger is seeded with **Erah's key plus a small set of known
keys** (seat/agent keys already in estate custody) so the door is not empty
when the gate lands. Seed list lives in the ledger, not in code; adding a key
is a deposit, not a deploy.

### Consent invariant

Deposit is **voluntary**. Ledger membership therefore doubles as
consent-to-be-contacted: a key in the ledger has opted into being answered
and attested; absence means the face does not process (and does not scrape)
them. This keeps the gate aligned with mem
`decision/seams-keys-to-deposit-pointer-hash-2026-11-18` (keys-to-deposit is
law) and the ask-time notice contract (§8.5).

## Verification battery (leg `v3n` must name each in the PR)

1. Bare request (no key/sig) → `400 bare_request`.
2. Valid sig + seeded key → `200` reply.
3. Valid sig + unseeded key → `402 deposit_first`.
4. Bad sig + known key → `403 bad_signature`.
5. Ledger stopped → `503 ledger_unavailable`, no forward.
6. Flood keyed requests → bucket still `429`s (stacking proof).
7. Seed keys accepted on day one (door not empty).

## Chain

| leg | id | blocked by | gate |
|---|---|---|---|
| epic | `04c` | — | — |
| light-review | `0sy` | — (frontier head) | — |
| work | `v3n` | `0sy` | — |
| review | `1r8` | `v3n` | `--requires review` |

`tk ready` after the cut shows exactly `04c` + `0sy` — dependency-enforced
frontier confirmed.

## Implementation rulings (leg v3n, 2026-12-16)

Bindings from light-review 0sy, as implemented on this branch:

- **F1 (HIGH) — ts KEPT in the signed payload, defended by skew window +
  replay cache.** Dropping ts would make a captured signed request replayable
  forever. `ledger_gate.TS_SKEW_WINDOW = 300s` (both directions; outside →
  `400 ts_skew`) plus a bounded replay cache keyed by sha256(sig), TTL = the
  window, cap 4096 (inside-window repeat → `403 replay`).
- **F2 — gate-vs-bucket ordering:** shape → ledger → signature run BEFORE the
  per-IP bucket and queue (design-note order); bare/malformed requests are
  rejected at shape and never consume bucket tokens. Bucket-ordering test
  proves both halves.
- **F3 — per-IP via CF-Connecting-IP:** the face is loopback behind the CF
  tunnel, so `client_address` is always loopback; the bucket reads
  `CF-Connecting-IP` (set by cloudflared on the loopback hop), falling back to
  `client_address` — the sanctioned shared-bucket posture for tunnel traffic.
- **F4 — deposit path:** the 402 hint names `POST /api/deposit` (same face):
  a self-signed `{pub, sig, ts, lease_until?, agent?, note?}` deposit appends a
  `key_deposit` row; `bin/key_deposit.py` is the CLI twin. Any agent may
  deposit its own key (F7 option 4).
- **F5 — ledger schema:** depositor key = `key:ed25519:<pub-b64>` in the same
  append-only `seams_ledger` (kind `key_deposit`; lookup = latest row per key
  across `key_deposit|key_revocation`, new index `idx_seams_ledger_key_kind`).
  Revocation is an appended `key_revocation` TOMBSTONE — the existing
  no-UPDATE/no-DELETE triggers make append the only mechanism. Rotation
  supersedes by version; an expired `lease_until` is refused
  (`402 detail lease_expired`), so neither a rotated-out nor an expired-lease
  key is admitted forever.
- **F6 — failure modes corrected:** the ledger is a LOCAL SQLite file; the
  enumeration is **locked / missing / corrupt** (all `503 ledger_unavailable`
  with `detail`, busy timeout 2s), not "BRIX outage". Key-absent is policy
  (402), never a failure mode. Hard block, no fail-forward, kept.
- **F7 — seed set tracks Erah's ruling:** `bin/ledger_seed.py` deposits the
  signed name key (Erah), the hardware key (launcher-hwkey lane, when
  presented), and the lease-to-agent row (lease_until + agent); the fourth
  element — agent-may-deposit-its-own — is the open `/api/deposit` path, not a
  row. Seed list lives in the ledger, not in code.
- **F13 — battery extended:** replay, ts-skew, malformed-key, ledger
  lock/timeout, bucket-ordering join the seven design-note items in
  `tests/test_ledger_key_gate.py` (18 tests, all green).