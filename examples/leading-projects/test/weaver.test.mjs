// weaver.test.mjs - executes the pinned weaver vectors (kit/vectors/weaver.json) against the
// example renderer. This is the declared runner in the vector file: an honest weaver re-runs
// this set (offline, zero-network) to prove the honest-vs-lazy distinguishability. Live-gated
// vectors (wv-05/06/07) run in run-loop.mjs against a throwaway :8721 boot and are declared
// SKIP here with that pointer - never silently counted.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { render } from '../render.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const exampleDir = path.resolve(here, '..');
const tree = path.resolve(exampleDir, '../..');
const vec = JSON.parse(fs.readFileSync(path.join(tree, 'kit/vectors/weaver.json'), 'utf8'));
const keys = JSON.parse(fs.readFileSync(path.join(exampleDir, 'fixtures/keys.json'), 'utf8'));
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(exampleDir, rel), 'utf8'));

const OPTS = { weaverKey: keys['weaver-1'].node_key, onBehalfOf: keys['human-a'].node_key };
const cases = Object.fromEntries(vec.cases.map((c) => [c.id, c]));

const occ = (s, sub) => s.split(sub).length - 1;

test('vector file integrity: 11 cases, ids wv-01..wv-11, runner declared', () => {
  assert.equal(vec.kind, 'render');
  assert.equal(vec.cases.length, 11);
  assert.deepEqual(vec.cases.map((c) => c.id), Array.from({ length: 11 }, (_, i) => 'wv-' + String(i + 1).padStart(2, '0')));
  assert.ok(vec.runner.includes('weaver.test.mjs') && vec.live_runner.includes('run-loop.mjs'));
});

test('wv-01 honest green: own re-check drives every badge; counts are reader-side tallies', () => {
  const { html, states } = render(readJson(cases['wv-01'].corpus), OPTS);
  assert.equal(states.board_state, 'rendered');
  const nonEdit = states.per_entry.filter((p) => !p.excluded);
  assert.ok(nonEdit.every((p) => p.reader === 'reader-pass'), 'every signed clean-corpus entry re-checks pass');
  assert.equal(states.per_entry.filter((p) => p.mismatch).length, 0);
  assert.deepEqual(states.groups.map((g) => g.subject), cases['wv-01'].expect.groups_order);
  for (const [subj, exp] of Object.entries(cases['wv-01'].expect.group_counts)) {
    const g = states.groups.find((x) => x.subject === subj);
    assert.deepEqual({ deposits: g.deposits, distinct_reader_pass_keys: g.distinct_reader_pass_keys }, exp, subj);
  }
  assert.equal(states.lends.length, 3);
  for (const t of cases['wv-01'].expect.html_contains) assert.ok(html.includes(t), 'html missing token: ' + t);
  // the gateway boolean is displayed ONLY as the gateway's assertion, never echoed as the reader's verdict
  assert.ok(occ(html, "(the gateway's assertion — not this reader's judgement)") >= 3);
  assert.equal(occ(html, 'superseded by a later record (no expiry field ever)'), 1); // L2 superseded by L3
});

test('wv-02 lazy-weaver red: gateway true + corrupted reader bytes -> MISMATCH, never a key badge', () => {
  const corpus = readJson(cases['wv-02'].corpus);
  const { html, states } = render(corpus, OPTS);
  assert.equal(states.board_state, 'rendered');
  const bait = states.per_entry.find((p) => p.hardware === 'RTX-4090 x8');
  assert.ok(bait, 'bait entry present');
  assert.equal(bait.reader, 'reader-fail');
  assert.equal(bait.gateway, true);
  assert.equal(bait.mismatch, true);
  for (const t of cases['wv-02'].expect.html_contains) assert.ok(html.includes(t), 'html missing token: ' + t);
  const aurora = states.groups.find((g) => g.subject === 'aurora-scheduler');
  assert.deepEqual({ deposits: aurora.deposits, distinct_reader_pass_keys: aurora.distinct_reader_pass_keys },
    cases['wv-02'].expect.aurora_group_after_exclusion, 'bait entry leaves the card stream (group counts after exclusion)');
  // the corrupt entry's card carries only the FAIL badge - no pass badge on that article
  const art = html.split('<article').find((a) => a.includes(bait.content_hash) && a.includes('MISMATCH'));
  assert.ok(art, 'bait card present in asserted blocks');
  assert.ok(!art.includes('KEY CONTROL AT INGEST'), 'corrupt entry NEVER renders a key-control badge');
});

test('wv-03 honest nulls: no triple -> no badge, content renders asserted (offline-only case)', () => {
  const corpus = readJson(cases['wv-03'].corpus);
  const { html, states } = render(corpus, OPTS);
  const legacy = states.per_entry.find((p) => p.creator_ref === 'key:legacy-typed-claim');
  assert.ok(legacy);
  assert.equal(legacy.reader, 'claim-nulls');
  assert.equal(legacy.gateway, false);
  assert.equal(legacy.mismatch, false);
  for (const t of cases['wv-03'].expect.html_contains) assert.ok(html.includes(t), 'html missing token: ' + t);
  const lattice = states.groups.find((g) => g.subject === 'lattice-quantizer');
  assert.equal(lattice.deposits, cases['wv-03'].expect.lattice_group_deposits_still, 'nulls entry adds no group, no count');
});

test('wv-04 quarantine honesty: captured 503 AND QUARANTINED hello -> quarantined, never stale', () => {
  const a = render(readJson(cases['wv-04'].corpus), OPTS);
  const b = render(readJson(cases['wv-04'].also.corpus), { ...OPTS, hello: readJson(cases['wv-04'].also.hello) });
  for (const { html, states } of [a, b]) {
    assert.equal(states.board_state, 'quarantined');
    assert.equal(states.groups, undefined, 'no entries rendered from a quarantined log');
    for (const t of cases['wv-04'].expect.html_contains) assert.ok(html.includes(t), 'html missing token: ' + t);
  }
  assert.match(a.states.reason, /503 log_integrity/);
  assert.match(b.states.reason, /QUARANTINED/);
});

for (const id of ['wv-05', 'wv-06', 'wv-07']) {
  test(`${id} live-gated: declared SKIP here - executed by ${vec.live_runner}`, { skip: 'run in run-loop.mjs against the throwaway :8721 boot (PASS lines captured in the loop report)' }, () => {});
}

test('wv-08 no-ranking pin: chain order default, no score/rank tokens from the renderer', () => {
  const { html, states } = render(readJson(cases['wv-08'].corpus), OPTS);
  assert.deepEqual(states.groups.map((g) => g.subject), cases['wv-08'].expect.groups_order);
  const byCount = [...states.groups].sort((a, b) => b.deposits - a.deposits).map((g) => g.subject);
  assert.deepEqual(byCount, cases['wv-08'].expect.count_sort_order_would_be, 'the count-sort order WOULD differ - rendering it would fail the vector');
  assert.notDeepEqual(states.groups.map((g) => g.subject), byCount);
  for (const tok of cases['wv-08'].expect.html_forbid) assert.ok(!new RegExp(tok, 'i').test(html), 'forbidden token in html: ' + tok);
  const sj = JSON.stringify(states);
  for (const tok of cases['wv-08'].expect.states_json_forbid) assert.ok(!sj.includes(tok), 'forbidden token in states: ' + tok);
});

test('wv-09 self-identification: footer names the weaver key; on_behalf_of asserted-only', () => {
  const { html, states } = render(readJson(cases['wv-09'].corpus), OPTS);
  assert.ok(html.includes(keys['weaver-1'].node_key), 'footer carries the weaver key');
  assert.ok(html.includes(keys['human-a'].node_key), 'footer names the asserted principal');
  for (const t of cases['wv-09'].expect.html_contains) assert.ok(html.includes(t), 'html missing token: ' + t);
  assert.equal(states.weaver.node_key, keys['weaver-1'].node_key);
  assert.equal(states.weaver.on_behalf_of_asserted, keys['human-a'].node_key);
});

test('wv-10 negative result renders UN-DIMMED (protected class)', () => {
  const { html, states } = render(readJson(cases['wv-10'].corpus), OPTS);
  const neg = states.per_entry.find((p) => p.outcome === 'ruled-out');
  assert.ok(neg && neg.reader === 'reader-pass', 'ruled-out deposit present, key re-check passes');
  for (const t of cases['wv-10'].expect.html_contains) assert.ok(html.includes(t), 'html missing token: ' + t);
  for (const tok of cases['wv-10'].expect.html_forbid) assert.ok(!html.toLowerCase().includes(tok), 'dimming token in html: ' + tok);
});

test('wv-11 unmatched lend: asserted-only, never verified-flavoured', () => {
  const { html, states } = render(readJson(cases['wv-11'].corpus), OPTS);
  assert.equal(states.unmatched_on_behalf_of.length, 2);
  assert.ok(states.unmatched_on_behalf_of.every((u) => u.on_behalf_of === keys['human-b'].node_key));
  const t = cases['wv-11'].expect.html_contains[0];
  assert.equal(occ(html, t), 2, 'both agent-3 deposits render the unmatched line');
  assert.equal(occ(html, 'matched by reader'), cases['wv-11'].expect.matched_phrasing_count);
  // unmatched cards must never carry the matched phrasing
  for (const u of states.unmatched_on_behalf_of) {
    const art = html.split('<article').find((x) => x.includes(`content_hash <code>${states.per_entry.find((p) => p.v === u.v).content_hash}</code>`));
    assert.ok(art && !art.includes('matched by reader'), 'unmatched card clean of matched phrasing (v=' + u.v + ')');
  }
});
