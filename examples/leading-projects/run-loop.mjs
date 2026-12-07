#!/usr/bin/env node
// run-loop.mjs - scripted FULL LOOP through the harness, zero-network, loopback-only:
//   boot throwaway node-one (default :8721 lane, clean dated data dir under ~/seams-data/loop-runs/)
//   -> GET /api/hello pin -> replay the fixture emit sequence via POST /api/ingest (bodies.json,
//   byte-exact from make-fixtures.mjs; signing path pinned by the tree's keys.mjs)
//   -> live adversarial ops (cross-key byte-squat -> expect 409 already_deposited; replay ->
//   expect duplicate:true original receipt; POST /api/edit typed name -> separate door)
//   -> GET /api/export -> run the example renderer -> serve the board on a PROBED FREE loopback
//   port (never 8721/4173/8080/8081/30000) -> assert render states -> teardown.
// Prints PASS/FAIL lines; exit non-zero on any FAIL. This is the e2e-style lane for vectors
// wv-05 (idempotence), wv-06 (no re-attribution), wv-07 (separate door) + a re-run of the
// offline assertions against a LIVE corpus.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { render } from './render.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const tree = path.resolve(here, '../..');
const { signBody, readKeyPairFile } = await import(path.join(tree, 'eom/node-one/attributed-text/keys.mjs'));
const { render: _r } = { render: render }; // (keeps import list honest)

const DATA_ROOT = process.env.SEAMS_DATA_DIR || path.join(process.env.HOME || os.homedir(), 'seams-data');
const KEYS_DIR = process.env.SEAMS_TEST_KEYS || path.join(DATA_ROOT, 'test-keys');
const WIRE = 'seams-wire/0.3-draft', FORMAT = 'seams-attribution-log/0-eom.2';
const FORBIDDEN_PORTS = [8080, 8081, 30000, 4173];

let fails = 0;
const ok = (cond, label, detail) => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${label}${detail !== undefined ? ' — ' + detail : ''}`);
  if (!cond) fails++;
};
function req(port, method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: data ? { 'content-type': 'application/json', 'content-length': data.length } : {} },
      (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch {} resolve({ status: res.statusCode, json: j, body: b }); }); });
    r.on('error', reject); if (data) r.write(data); r.end();
  });
}
function probePort(p) {
  if (FORBIDDEN_PORTS.includes(p)) return false;
  try { const s = net.createServer(); s.listen(p, '127.0.0.1'); s.close(); return true; } catch { return false; }
}
function pickPort(base) { for (let p = base; p < base + 30; p++) if (probePort(p)) return p; throw new Error('no free port from ' + base); }

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const runDir = path.join(DATA_ROOT, 'loop-runs', stamp);
fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });

const PORT = probePort(8721) ? 8721 : pickPort(8722);
const child = spawn(process.execPath, [path.join(tree, 'eom/node-one/attributed-text/server.mjs')], {
  // same sanctioned env knobs as the fixture boot; published shape untouched on public nodes (F1)
  env: { ...process.env, PORT: String(PORT), DATA_DIR: runDir, BIND_HOST: '127.0.0.1',
         INGEST_LIMIT: '60', GLOBAL_LIMIT: '240', EDIT_LIMIT: '20' },
  stdio: ['ignore', 'pipe', 'pipe'], detached: true,
});
child.stdout.on('data', () => {}); child.stderr.on('data', () => {});
const teardown = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} try { child.kill('SIGKILL'); } catch {} };
process.on('exit', teardown);

async function up() { for (let i = 0; i < 60; i++) { try { const h = await req(PORT, 'GET', '/api/hello'); if (h.json?.ok) return h.json; } catch {} await new Promise((r) => setTimeout(r, 100)); } throw new Error('no boot'); }

// ---------- hello pin (REQ-HELLO-1/2/4) ----------
const hello = await up();
ok(hello.wire === WIRE, 'hello wire pin', hello.wire);
ok(hello.format === FORMAT, 'hello format pin', hello.format);
ok(hello.integrity === 'ok', 'hello integrity ok', hello.integrity);
ok(hello.gate && JSON.stringify(hello.gate.kinds) === JSON.stringify(['node-key', 'session-log']), 'hello closed kind gate advertised verbatim', JSON.stringify(hello.gate?.kinds));

// ---------- replay fixture sequence (byte-exact bodies) ----------
const bodies = JSON.parse(fs.readFileSync(path.join(here, 'fixtures/bodies.json'), 'utf8'));
const privOf = (alias) => {
  const af = path.join(KEYS_DIR, alias + '.alias.json');
  let rec = null; try { rec = JSON.parse(fs.readFileSync(af, 'utf8')); } catch {}
  // relative key_file values resolve against DATA_ROOT (portable fixtures); absolute accepted unchanged
  const kf = rec && rec.key_file ? (path.isAbsolute(rec.key_file) ? rec.key_file : path.resolve(DATA_ROOT, rec.key_file)) : null;
  const pair = kf ? readKeyPairFile(kf) : null;
  if (!pair) throw new Error('missing test key for ' + alias + ' (run make-fixtures.mjs first; TEST KEYS ONLY, lives in ' + KEYS_DIR + ')');
  return pair.privB64;
};
const nodeKeyOf = (alias) => JSON.parse(fs.readFileSync(path.join(KEYS_DIR, alias + '.alias.json'), 'utf8')).node_key;

let lastR1Receipt = null, r1Body = null;
for (const item of bodies) {
  const r = await req(PORT, 'POST', '/api/ingest', item.body);
  const good = r.status === 200 && r.json?.status === 'deposited';
  ok(good, `emit ${item.id ?? item.name} (${item.phase})`, good ? `creator_verified=${r.json.creator_verified}` : JSON.stringify(r.json));
  if ((item.id ?? '') === 'rnd-R1') { lastR1Receipt = r.json; r1Body = item.body; }
}
fs.writeFileSync(path.join(runDir, 'export-live.json'), JSON.stringify((await req(PORT, 'GET', '/api/export')).json, null, 2) + '\n');
const exportLive = (await req(PORT, 'GET', '/api/export')).json;

// ---------- wv-05 idempotence / dedup ----------
{
  const replay = await req(PORT, 'POST', '/api/ingest', r1Body);
  ok(replay.status === 200 && replay.json?.duplicate === true, 'wv-05 replay acks duplicate:true', JSON.stringify({ status: replay.status, duplicate: replay.json?.duplicate }));
  ok(replay.json?.payload_hash === lastR1Receipt?.payload_hash && replay.json?.receipt === lastR1Receipt?.receipt,
    'wv-05 replay returns the ORIGINAL receipt (byte-identical fields)', replay.json?.receipt);
  const x2 = (await req(PORT, 'GET', '/api/export')).json;
  const r1hits = x2.entries.filter((e) => e.provenance?.payload_hash === lastR1Receipt.payload_hash);
  ok(r1hits.length === 1, 'wv-05 replayed bytes appear EXACTLY ONCE in export', String(r1hits.length));
}

// ---------- wv-06 no re-attribution (cross-key byte-squat) ----------
{
  const squatter = 'agent-2';
  const body = { op: 'emit', kind: 'session-log', node_key: nodeKeyOf(squatter),
    content_b64: r1Body.content_b64, derivation: 'original', parents: [],
    provenance: { origin: 'authored', attributed_to: { name: 'kyma-benchmarker-2' } }, id: 'squat-R1' };
  body.sig = signBody(privOf(squatter), body);
  const sq = await req(PORT, 'POST', '/api/ingest', body);
  ok(sq.status === 409 && sq.json?.error === 'already_deposited', 'wv-06 identical bytes from a second key -> 409 already_deposited', `${sq.status} ${sq.json?.error}`);
  const x3 = (await req(PORT, 'GET', '/api/export')).json;
  const r1entries = x3.entries.filter((e) => e.provenance?.payload_hash === lastR1Receipt.payload_hash);
  ok(r1entries.length === 1 && r1entries[0].creator_ref === nodeKeyOf('agent-1'),
    'wv-06 first depositor keeps the credit; squat never re-attributes', r1entries[0]?.creator_ref);
}

// ---------- wv-07 separate door: /api/edit typed name never enters the deposit stream ----------
const EDIT_MARKER = 'DEMO-EDIT-MARKER-MUST-NOT-APPEAR-ON-BOARD';
{
  const state = (await req(PORT, 'GET', '/api/state')).json;
  const ed = await req(PORT, 'POST', '/api/edit', { name: 'typed-name-demo', text: EDIT_MARKER + ' — a typed name changes the open demo page; it is a claim, forever.', base_v: state.v ?? 0 });
  ok(ed.status === 200 && ed.json?.ok === true, 'wv-07 /api/edit accepted (separate door)', String(ed.status));
}

// ---------- export -> render -> serve -> assert ----------
const corpus = (await req(PORT, 'GET', '/api/export')).json;
ok(corpus.entries.some((e) => e.provenance?.entry_kind === 'edit'), 'wv-07 the edit entry IS in the raw export (renderer must exclude it)', 'entry_kind=edit present');
const weaverKey = nodeKeyOf('weaver-1');
const { html, states } = render(corpus, { weaverKey, onBehalfOf: nodeKeyOf('human-a') });
fs.writeFileSync(path.join(runDir, 'board.html'), html);
fs.writeFileSync(path.join(runDir, 'states.json'), JSON.stringify(states, null, 2) + '\n');
fs.writeFileSync(path.join(runDir, 'hello-live.json'), JSON.stringify(hello, null, 2) + '\n');

const BOARD_PORT = pickPort(8941);
const board = http.createServer((rq, rs) => { rs.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); rs.end(html); });
await new Promise((res, rej) => { board.once('error', rej); board.listen(BOARD_PORT, '127.0.0.1', res); });
const got = await req(BOARD_PORT, 'GET', '/');
ok(got.status === 200 && got.body.includes('leading projects'), `board served on 127.0.0.1:${BOARD_PORT} (free-loopback, probed)`, String(got.status));
board.close();

// shared render assertions on the LIVE corpus
ok(states.board_state === 'rendered', 'live board rendered', states.board_state);
ok(!got.body.includes(EDIT_MARKER) && states.edits_excluded >= 1,
  'wv-07 edit entry NEVER in the deposit stream (excluded count ' + states.edits_excluded + ')', EDIT_MARKER + ' absent from board');
ok(JSON.stringify(states.groups.map((g) => g.subject)) === JSON.stringify(['lattice-quantizer', 'aurora-scheduler']),
  'live chain-order grouping (lattice first, count-sort would flip)', JSON.stringify(states.groups.map((g) => g.subject)));
{
  const n1 = states.per_entry.find((p) => p.outcome === 'ruled-out');
  ok(n1 && n1.reader === 'reader-pass' && html.includes('NEGATIVE RESULT (ruled-out)') && html.includes('opacity:1'),
    'live negative result present, un-dimmed, full weight');
}
{
  const unmatched = states.unmatched_on_behalf_of;
  ok(unmatched.length === 2 && unmatched.every((u) => u.on_behalf_of === nodeKeyOf('human-b')),
    'live unmatched on_behalf_of (agent-3 x2 -> asserted only)', JSON.stringify(unmatched.map((u) => u.v)));
}
ok(html.includes(weaverKey) && /on_behalf_of/.test(html) && /asserted only/.test(html), 'live footer self-identification (weaver key + asserted-only line)');

teardown();
console.log(fails ? `\nLOOP RESULT: ${fails} FAIL line(s)` : '\nLOOP RESULT: all live assertions PASS');
process.exitCode = fails ? 1 : 0;
