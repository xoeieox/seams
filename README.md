# SEAMS

Protocol-version seed for the SEAMS wire - the attribution and value-routing
protocol for creative work shared across AI-augmented collaborators.

**What this is, and why it exists.** Two problems, one wire. First, the
attribution hole: AI-assisted creative work currently erases attribution -
the model's output leaves no record of which human work it came from, and
there is no path for value to flow back to that human. Second, the
structural hole: whatever fixes the first must not recreate what it
rejects - a fix owned by a gatekeeper, swayed by a hierarchy, or opinionated
in the protocol itself can't empower all people, and the only way to build
it properly is with everybody helping. SEAMS is the protocol for both at
once - a signed, consent-first, fail-closed wire on which a work carries
who made it, what use is permitted, and where value routes. The protocol
layer is opinionless by design: it moves signed messages about consent,
attribution, and compensation ratios, and the morals and decisions stay
with the entities on the ends of the wire. It is also the referee: a deterministic
battle-test kit that checks any implementation against the protocol's
counted vectors. This repo is a seed, not a product - the protocol
contract, its invariants, the vector suite that pins behavior, and a
zero-infrastructure reference target you can run on any machine with
Python 3.

This repo is the publishable form of the SEAMS wire spec (edition
**0.3-draft**): the counted vector suite that pins its behavior, the
battle-test kit that referees a model against it, and a reference stub
target so everything here runs with zero infrastructure.

**Edition: `seams-wire/0.3-draft` · seed tag: `v0.3-draft-seed.1`**

## Running the node / launcher

Two runtime artifacts in this repo are runnable today, both zero-dependency
plain Node — no build step, no install, no `node_modules`:

- **The node** — `eom/node-one/attributed-text/`: one page of text anyone can
  change; every word keeps the name of who wrote it. `node server.mjs` serves
  the JSON API and static page at `http://127.0.0.1:8080` (loopback bind;
  `BIND_HOST`/`PORT`/`DATA_DIR` to relocate). A non-loopback bind refuses to
  boot unless the operator acknowledges it with
  `SEAMS_ALLOW_PUBLIC_BIND=I-know-what-this-means` — that is not the ruled
  public posture.
- **The launcher (control plane)** — `eom/launcher/`: the local web UI that
  fronts the node and the public gateway, loopback-only by design. One
  command boots both servers and prints the URL to open:

```sh
cd eom/launcher
SEAMS_GATEWAY_URL=https://seams.fyi node launch.mjs
```

`launch.mjs` is self-locating and port-hygienic: it reuses servers already
running and never crashes on a busy port (default launcher UI on 4173,
node-one on 8080; `PORT`/`NODE_ONE_PORT`/`NODE_ONE_URL`/`OPS_DIR` to adjust).
To run the control-plane server alone against an already-running node:
`node server.mjs` from `eom/launcher/`. The launcher binds loopback only and
refuses to start with a non-loopback `NODE_ONE_URL`; exposure is
blocked-on-ruling.

**Requirement:** Node 18 or newer on the device — nothing else. (The
`@tauri-apps/cli` devDependency in `eom/launcher/package.json` is desktop
shell build tooling only, never needed to run the above; the Tauri shell
itself is unvalidated — see `eom/launcher/README.md`.)

**Gateway contract:** `SEAMS_GATEWAY_URL` is a boot-time-only contract and a
bare https origin — no credentials, no path, no query. The public demo
gateway is `SEAMS_GATEWAY_URL=https://seams.fyi`. There is no UI setter: a
decorated or wrong-scheme URL is a boot-time refusal, and with no gateway
injected the `/gateway/*` send routes are simply absent (404).

The full install/run docs live beside the artifacts:
`eom/launcher/README.md` (the launcher walkthrough and ladder of truth;
suites: `npm test` and `npm run e2e` from that directory) and
`eom/node-one/attributed-text/README.md` (the node walkthrough; suite:
`node --test test/*.test.mjs`).

## What is in here

| Path | What it is |
|---|---|
| `spec/WIRE-V0.md` | The SEAMS wire spec, edition 0.3-draft - **start reading here (section 1)** |
| `spec/WIRE-CLAIMS-DRAFT.md` | Draft claims/receipt API surface (drafted, not built) |
| `spec/INVARIANTS.md` | The nine canonical invariants (N1-N9) plus ratified additions A1-A4, A6 |
| `spec/FIELD-NAMING.md` | The field-naming ruling for rail-specific names |
| `kit/vectors/` | 8 JSON vector suites - **131 counted cases** - pinned by `kit/vectors/MANIFEST.sha256` |
| `kit/` | The battle-test kit (Python standard library only): oracles, vectors runner, fake endpoint, bootstrap |
| `kit/stub/seams_stub.py` | The reference stub target - a complete in-process wire implementation |
| `docs/` | `PROTOCOL-DECISIONS.md` (the ratified decisions this seed carries), the protocol narrative (sections 01-02), and the archived original README under `docs/archive/` |
| `MANIFEST.sha256` | sha256 manifest of every tracked file; `sha256sum -c MANIFEST.sha256` must pass in a fresh checkout |
| `PROVENANCE.txt` | Where every seeded artifact came from |
| `HELPER.md` | Pointer to the real zephyr helper branch (not vendored here) |

## Reading order

- **The contract:** `spec/WIRE-V0.md`, top to bottom, starting at section 1.
  That is the wire spec this seed carries.
- **The referee's canon:** `spec/INVARIANTS.md` - the invariants the oracles
  check against; a pass is "no counter-example found", never a proof.
- **The executable proof:** `kit/` - the battle-test kit and the vector
  suite that pins the spec's behavior.
- **The record:** `docs/PROTOCOL-DECISIONS.md` for the ratified decisions,
  `docs/` for the protocol narrative and archived packet README.
- **The helper pointer:** `HELPER.md` - the real zephyr wire implementation
  the kit can drive is intentionally not vendored into this repo; HELPER.md
  is the one-line pointer to where it lives and its unverified-parity status.

## Vector suites (131 cases)

| Suite | Cases | Covers |
|---|---|---|
| `character_layers.json` | 10 | identity layering |
| `check_use.json` | 35 | use-term checks, the core verdict surface |
| `deep_splits.json` | 6 | recursive/derived split shapes (draft) |
| `emit.json` | 9 | manifest emission |
| `hardening.json` | 25 | malformed and adversarial inputs |
| `payments.json` | 19 | payment/leg shapes |
| `scene_tags.json` | 6 | scene tagging |
| `suggested.json` | 21 | advisory suggested-work declarations |

Every case carries its expected verdict; the oracles referee responses
against the invariants, and a pass means "no counter-example found", never
a proof.

## Run the kit

```sh
cd kit
python3 battle.py selftest          # vectors + oracles against the stub, no network
```

Expected on success: **`stub: 131/131 vectors pass`** (a readable refusal
on failure names the failing vector). The vector count is 131 by counted
truth; note that `kit/README.md` still carries a known stale prose figure
of 127 - the kit files are byte-locked upstream, and the reconciliation is
tracked for the next migration pass, not a defect in the seed.

That is the whole zero-dependency loop: the stub target is in-process, the
oracles are deterministic, and the model is the attacker, never the judge.
For the full kit (fake endpoint, fuzz, LLM targets) see `kit/README.md`.

## Layout note

The kit discovers its vectors and stub relative to its own directory, so
they live under `kit/vectors/` and `kit/stub/` rather than at the repo
root. Everything in `kit/` is self-contained.

## Provenance and decisions

`PROVENANCE.txt` records where each seeded artifact came from, and
`docs/PROTOCOL-DECISIONS.md` records the protocol decisions this seed
carries.

## Status

Seed cut under tag `v0.3-draft-seed.1`, carrying wire edition 0.3-draft.
The 0.3-draft to 0.4 promotion is queued separately (stub behavior pins,
claims API build-out, helper parity evidence) and will bump the wire
edition in `spec/WIRE-V0.md` when it lands.

## Naming note (2026-12-15)

The protocol's third field was renamed from *compensation* to *resources*. The triad is now
attribution, consent, resources - one word each, plain register. Two justifications:
compensation asks what you got paid - transactional, acquisition-shaped - while resources asks
what you pledge to share, at what granularity; and because consent is granular, resources are
granular too. A resource is a pledge that something else makes good on: Seams holds the means
(ledger, consent, receipt) but does not run the rail. The field stays open - one tree, $1, a
compute token, a jug of milk - because a ledger of possibility must be flexible to receive a
possibility I am unaware of.
