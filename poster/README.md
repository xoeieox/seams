# seams-poster v0 (build: seams-poster-v0)

One operator composes one markdown file, runs `poster stage`, reviews it, runs
`poster publish --confirm <sha256-prefix>`. The tool fans out to Reddit,
Fediverse, and Nostr through three small adapters, then makes the deposit: one
pointer row in the ledger + a byte-identical convention-conformant artifact
with provenance sidecar. Built to `specs/2026-11-24-seams-social-push-spec-glm.md`
(v2-final) plus Erah's signed-consent law (2026-12-06).

**Phase status: TEST PHASE.** Dry runs write only `test-ledger.jsonl` and
`test-artifacts/`. Live publishing is fail-closed by quadruple gate (see
Gates). Nothing here has ever touched a venue.

## Laws enforced in code

- **Consent gate:** `stage` -> review -> `publish --confirm <sha-prefix>`. Two
  explicit human actions; the confirm prefix must match BOTH the staged hash
  and the file's current hash (typo-proof, edit-after-stage-proof).
- **NO CRON EVER PUBLISHES:** there is no scheduled code path; `publish` lives
  only in the human-invoked CLI. `doctor` is the only timer-safe command
  (no timer is installed in this phase).
- **Signed proof-of-intent (Erah law 2026-12-06):** at the confirm stage, every
  publish signs an Ed25519 signature over the canonical publish payload
  (content_id + file + title + targets + per-venue rendered-text hashes +
  consent prefix + timestamp). The deposit row carries `signature`,
  `signature_pubkey`, `signature_alg`, `signature_tier`
  (`hardware-key|launcher|pin|agent-affirmed`), `signed_payload_sha256`, and
  A2 key provenance (`key_source`, `key_pubkey_fingerprint`).
  The deposit writer REFUSES unsigned rows - an unsigned publish is
  structurally impossible. Dry runs sign with a throwaway in-memory test key
  and are pinned to tier `agent-affirmed` (the operator-held tiers can only
  come from a real key at confirm time).
- **Consent-to-bytes binding (A1, hardening 2026-12-06):** before anything
  fires, publish asserts signed venue hashes == staged `rendered_sha256` ==
  the exact bytes about to go on the wire. Any drift => refuse + re-stage.
  A `resume` NEVER re-signs: it reuses the intent row's persisted signed
  payload + signature verbatim (a ledger without the persisted payload is
  refused with "consent consumed"), and may only re-fire a subset of the
  intent's consented targets.
- **Fail-closed adapters:** `plan()` paths do zero network I/O and print the
  exact wire calls that WOULD fire (secret values redacted); only `live()`
  touches sockets, and only through the gates below.
- **Append-only ledger:** rows are never rewritten; row-kind discriminator
  (`canonical` | `social-state`), one-way reference rule, named `state_digest`
  field, named media-hash fields - all validated on write (see
  `decision/seams-staterows-discriminator-and-digest-2026-11-24`).
- **Deposit-is-a-pointer-row:** ledger rows are pointer-pure (content_id +
  locations + signature fields, never content bytes). The pinned artifact
  (byte-identical file + provenance sidecar, re-hash verified) stands in
  locally at `test-artifacts/`; live mode writes `/room/seams/` on BRIX via
  rsync+sha256 re-verify (`decision/seams-social-push-deposit-pin-2026-11-24`).
- **No silent truncation:** over-limit Fediverse/Nostr payloads are `error`
  rows naming the fix. No silent retries: `uncertain` is never auto-retried
  (WARN + operator look); retry is `poster resume`.

## Gates (live publishing, this phase: all closed)

A live publish requires ALL of:
1. consent gate PASS (stage + `--confirm` prefix),
2. `config.json` `"live_enabled": true` (currently **false**),
3. env `SEAMS_LIVE_APPROVED=1` (Erah's per-run anchor; live venue testing is a
   gated act: anchor deposit + consent per post),
4. `--tier hardware-key|launcher|pin` (operator tiers ONLY - A2 hardening
   2026-12-06: tier `agent-affirmed` is refused on live UNCONDITIONALLY; the
   former `SEAMS_LIVE_ALLOW_AGENT_AFFIRMED=1` channel was REMOVED, the env is
   dead and setting it has no effect),
5. the signing key from the operator's chmod-600 env FILE
   (`SEAMS_SIGNING_KEY_FILE` in the `--env` file) - an ambient
   `SEAMS_SIGNING_KEY_PEM` in the process environment is REFUSED (B3: the env
   file is the only audited key surface),
6. the signer key's fingerprint (sha256 of the raw pubkey, first 32 hex) MUST
   be pinned in `config.json` `signer_pubkey_fingerprints` (A2) - unlisted
   keys are refused; `poster doctor` reports the allowlist state.

Any missing gate => refused, fail closed, nothing fires. The BRIX live-deposit
path (`lib/deposit.mjs depositArtifactToBrix`) is reachable only from here -
a dry run CANNOT write `/room/seams/`.

## Commands

```
node poster.mjs stage posts/<file>.md
node poster.mjs publish posts/<file>.md --confirm <sha256-prefix-8+> \
     [--dry-run] [--tier hardware-key|launcher|pin|agent-affirmed] \
     [--env <envfile>] [--only reddit,fediverse,nostr]
node poster.mjs resume <content-id> [--dry-run] [--env <envfile>]
node poster.mjs doctor [--net] [--verify]   # --verify re-checks every ledger
                                            # signature + artifact bytes (A5)
node post-verify.mjs [--ledger ledger.jsonl] [--artifacts test-artifacts]
     # STANDALONE second-party verifier: node:crypto only, ZERO project imports;
     # re-verifies every deposit signature, artifact hash, and signed venue
     # hash against an independent re-render (claims-F1 loop closed)
node poster.mjs retract <content-id> <target> --note "..." [--dry-run]
node poster.mjs rehearsal [--fresh] [--post posts/<file>.md] [--env <envfile>]
node poster.mjs mint-fediverse <instance-url>
npm test        # 97 tests, node:test, zero network (incl. adversarial-panel
                # regression battery replaying the breaker PoC classes)
npm run rehearsal
```

- `rehearsal` is the one-command proof: stage -> consent negatives -> dry
  fan-out across all three venues -> signed TEST-ledger deposit row -> byte-
  identity artifact verify -> idempotent re-run -> live-gate refusal proof.
  `--fresh` archives the prior TEST ledger/artifacts under `state/archive/`
  (moved, never deleted).
- `publish` without `--dry-run` in this phase always prints the refusal list.
- Resume semantics: `publish` never re-fires `uncertain`; `resume` (explicit,
  operator-invoked) re-fires targets lacking an ok row and re-verifies file
  bytes still match the content_id (an edit is a NEW post, never a resume).
  The first deposit row is immutable; completions show up as new result rows
  (append-only - the deposit row's platforms map reflects the first fan-out).

## Canonical post format (frontmatter)

`title, date, slug, tags[], short (<=480), canonical_url, canonical_kind
(repo|room|node)`, optional `subreddit`, `targets`, `supersedes`.
`posts/2026-12-06-shapes-wedge-hello.md` is the worked example;
`posts/2026-12-06-resume-demo.md` demonstrates the resume/partial-fan-out story.

Per-venue rendering (deterministic, shown at stage):
reddit = title + full markdown body; fediverse = `short` + canonical link
(instance char limit, default 500); nostr = title + full body <=1000 chars,
else `short` + link. Nostr relays and Fediverse instance live in `config.json`
(placeholders marked `REPLACE_ME` - set before any live use).

## Secrets

Copy `.env.example` to `~/.config/seams-poster/env` (OUTSIDE the tool dir),
`chmod 600`. Never commit secrets; the rehearsal fake env (`test/fake-env`)
holds obviously-fake values only. Nostr uses a DEDICATED posting key, never
the main identity. GoToSocial <0.19.0 tokens are unscoped - prefer the
settings-panel app path.

## Dependencies / footprint

Borrowed (npm, installed in-worktree): `nostr-tools@2.26.1` (schnorr event
signing + SimplePool per-relay publish; note the spec's `@nostr/tools` is the
same nbd-wtf project published as `nostr-tools`) and `ws@8` (Node WebSocket).
`node_modules` total: ~10 MB. Custom core: ~1,300 lines across poster.mjs +
lib/ + tests (ledger/deposit/consent/sign/render/lint/adapters).

## Scheduling (when live phase comes)

Only `doctor` may be timer-scheduled (weekly systemd USER timer, doctor-only):
```
~/.config/systemd/user/seams-poster-doctor.{timer,service}
```
No timer is installed now. There is no code path by which any scheduler can
reach `publish`.

## Layout

```
poster.mjs            CLI + consent/live gates + publish/resume/rehearsal
lib/config.mjs        config.json + secrets env loader (chmod-600 checks)
lib/frontmatter.mjs   canonical post parser (fail-closed required keys)
lib/render.mjs        deterministic per-venue rendering, no silent truncation
lib/lint.mjs          banned-words lint hook (list pending Erah enumeration)
lib/ledger.mjs        append-only JSONL + schema/discriminator validation
lib/sign.mjs          Ed25519 proof-of-intent at confirm (tiers enforced)
lib/deposit.mjs       pointer row + test artifact store + gated BRIX /room/seams/
lib/reddit.mjs        adapter (plan/live split, per-run token, 401 re-mint)
lib/fediverse.mjs     adapter (statuses POST, char-limit contract)
lib/nostr.mjs         adapter (kind-1 schnorr, per-relay result rows)
test/                 61 tests + fixtures + fake envs
test-ledger.jsonl     TEST ledger (only ledger this phase writes)
test-artifacts/       TEST deposit artifact store (stand-in for /room/seams/)
```
