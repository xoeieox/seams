# leading-projects — honest-weaver loop harness

Offline+loopback example that exercises the SEAMS research-deposit corpus end to end:
fixture capture, replay, render, and the weaver vectors (`kit/vectors/weaver.json`).
Envelope conventions are the ratified `seams-research/0` + `seams-lend/0` pair
(latest-wins; rename of the earlier rnd token applied per Erah's 2026-11-13 ruling).
Everything here is test data with TEST KEYS ONLY (0600, minted under
`~/seams-data/test-keys/`, outside the repo tree).

## Rate shape vs fixture seeding (finding F1)

The published public rate shape — 10 deposits per IP per 10-minute window
(`eom/endpoint-surface/requirements.yaml`, INGEST budget) — cannot seed a corpus
of more than 10 deposits inside a single window on a public-shaped boot. The
fixture generator and the live loop therefore boot a **throwaway loopback node**
and raise the budgets via the server's **sanctioned env knobs only**:
`INGEST_LIMIT`, `GLOBAL_LIMIT`, `EDIT_LIMIT`. This is legitimate *fixture
seeding on a loopback throwaway boot*, not a rate-limit bypass: public-facing
nodes keep the published shape untouched, and the knobs are the documented
operator mechanism the spec already allows. `make-fixtures.mjs` and
`run-loop.mjs` carry inline comments to this effect; do not copy the raised
limits to anything that could face a real network.

## Render doctrine (render-level vectors)

The render-level vectors in `kit/vectors/weaver.json` bind **our reference
board** (`render.mjs` → this example's renderer) only. They do not bind — and
must never be used to police — what a third-party agent does with the raw
exported data. Anyone may render the corpus as they choose: bar graph,
dashboard, fish tank. The floor for **any** renderer is honesty-in-claims only:

- trust labels (key-verified / gateway-attested / depositor-asserted) must
  reflect the **reader's own re-check** of signatures at render time, not the
  gateway's say-so;
- **no fabricated rankings-as-fact** — weight may appear in views, never as a
  gate, and no invented ordering may be presented as truth;
- a **self-identification footer** is required: the weaver key that rendered
  the view, plus explicit asserted-only lines so the reader sees what was
  never key-verified.

Visuals are free; claims are accountable.

## Re-run commands

```bash
# fixtures (mints test keys on first run, reuses deterministically after):
cd /home/jellyfish/seams/examples/leading-projects && node make-fixtures.mjs
# offline vectors (kit's declared runner for kit/vectors/weaver.json):
cd /home/jellyfish/seams && node --test --test-concurrency=1 examples/leading-projects/test/weaver.test.mjs
# live loop (boot:replay:wv-05/06/07:board:assert:teardown — all 35 assertions print PASS/FAIL):
cd /home/jellyfish/seams/examples/leading-projects && node run-loop.mjs
# baselines:
seams node-test && seams launcher-test && seams e2e
cd /home/jellyfish/seams/kit && python3 battle.py selftest   # 131/131 + DEFERRED line
# manifest re-pin after ANY tracked change (prints "MANIFEST.sha256: N entries"):
cd /home/jellyfish/seams && git add <changed-tracked-files> && bash scripts/regen-manifest.sh
```
