#!/usr/bin/env node
// make-fixtures.mjs - generates the OFFLINE FIXTURE CORPUS for the leading-projects example.
// TEST KEYS ONLY: mints fresh disposable Ed25519 pairs under SEAMS_TEST_KEYS (default
// ~/seams-data/test-keys/, 0600, OUTSIDE the repo tree). No real key material anywhere near
// this path. The corpus is captured from a throwaway node-one boot (byte-identical export
// shape by construction - it IS a captured GET /api/export), then post-processed offline for
// the two adversarial corpora. Replays deterministically via run-loop.mjs + bodies.json.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import os from 'node:os';

const here = path.dirname(fileURLToPath(import.meta.url));
const tree = path.resolve(here, '../..');
const { generateKeyPair, writeKeyPairFile, readKeyPairFile, signBody } = await import(path.join(tree, 'eom/node-one/attributed-text/keys.mjs'));

const DATA_ROOT = process.env.SEAMS_DATA_DIR || path.join(process.env.HOME || os.homedir(), 'seams-data');
const KEYS_DIR = process.env.SEAMS_TEST_KEYS || path.join(DATA_ROOT, 'test-keys');
const FIX_DIR = path.join(here, 'fixtures');
const BOOT = path.join(DATA_ROOT, 'fixture-boot', new Date().toISOString().replace(/[:.]/g, '-'));
const WIRE = 'seams-wire/0.3-draft', FORMAT = 'seams-attribution-log/0-eom.2';

function freePort(start) {
  for (let p = start; p < start + 12; p++) {
    const s = net_listen(p); if (s) return s;
  }
  throw new Error('no free port in range');
}
import net from 'node:net';
function net_listen(p) { try { const s = net.createServer(); s.listen(0, '127.0.0.1', () => {}); s.close(); return null; } catch { return null; } }
// synchronous probe: try to bind, close immediately
function probePort(p) {
  try { const s = net.createServer(); s.listen(p, '127.0.0.1'); s.close(); return true; } catch { return false; }
}
function pickPort(base) { for (let p = base; p < base + 20; p++) if (probePort(p)) return p; throw new Error('no free port'); }

function req(port, method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: data ? { 'content-type': 'application/json', 'content-length': data.length } : {} },
      (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, json: (() => { try { return JSON.parse(b); } catch { return { raw: b }; } })() })); });
    r.on('error', reject); if (data) r.write(data); r.end();
  });
}

async function boot(port, dataDir) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const child = spawn(process.execPath, [path.join(tree, 'eom/node-one/attributed-text/server.mjs')], {
    // Throwaway loopback boot for fixture capture. Rate shape stays DEFAULT for reads/edits; the
    // per-IP ingest budget is raised via the server's documented env knob ONLY because the 17-emit
    // corpus sequence exceeds the published public shape (INGEST_LIMIT 10/IP/window) - loopback
    // test rig, public nodes keep the published shape (finding F1 in the loop-test report).
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, BIND_HOST: '127.0.0.1',
           INGEST_LIMIT: '60', GLOBAL_LIMIT: '240' }, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
  });
  child.stdout.on('data', () => {}); child.stderr.on('data', () => {});
  for (let i = 0; i < 50; i++) {
    try { const h = await req(port, 'GET', '/api/hello'); if (h.json && h.json.ok) return child; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill(); throw new Error('server did not boot');
}

// ------------------------------------------------------------------ keys (TEST keys only - disposable, OUTSIDE the repo)
fs.mkdirSync(KEYS_DIR, { recursive: true, mode: 0o700 });
const NAMES = ['human-a', 'human-b', 'agent-1', 'agent-2', 'agent-3', 'weaver-1'];
const keys = {}; const keyFiles = {};
for (const n of NAMES) {
  // alias.json is the durable alias->keyfile map (key files carry RANDOM basenames - never
  // re-derive the pairing by filename prefix). Reuse across regenerations keeps the corpus stable.
  const af = path.join(KEYS_DIR, n + '.alias.json');
  let rec = null; try { rec = JSON.parse(fs.readFileSync(af, 'utf8')); } catch {}
  let pair = rec && rec.key_file ? readKeyPairFile(rec.key_file) : null;
  if (!pair || pair.nodeKey !== rec.node_key) {
    const p = generateKeyPair();
    const file = writeKeyPairFile(KEYS_DIR, p); // {v:1,node_key,priv_b64} at 0600, random basename
    pair = readKeyPairFile(file);
    if (!pair || pair.nodeKey !== p.nodeKey) throw new Error('minted key failed read-back: ' + n);
    rec = { alias: n, node_key: p.nodeKey, key_file: file };
    fs.writeFileSync(af, JSON.stringify(rec) + '\n', { mode: 0o600 });
  }
  keys[n] = { nodeKey: pair.nodeKey, privB64: pair.privB64 }; keyFiles[n] = path.basename(rec.key_file);
}

// ------------------------------------------------------------------ emit helpers
let PORT = null; const bodies = []; const receipts = [];
function announceBody(name, who) {
  const b = { op: 'emit', kind: 'node-key', node_key: keys[name].nodeKey, derivation: 'original', parents: [],
    provenance: { origin: 'authored', attributed_to: { name: who } }, id: 'announce-' + name };
  b.sig = signBody(keys[name].privB64, b); return b;
}
function emitBody(name, envelope, id) {
  const b = { op: 'emit', kind: 'session-log', node_key: keys[name].nodeKey,
    content_b64: Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64'),
    derivation: 'original', parents: [],
    provenance: { origin: 'authored', attributed_to: { name: envelope.agent_label || name } }, id };
  b.sig = signBody(keys[name].privB64, b); return b;
}
async function post(b, expectStatus = 200) {
  const r = await req(PORT, 'POST', '/api/ingest', b);
  if (r.status !== expectStatus) throw new Error(`ingest ${b.id}: expected ${expectStatus}, got ${r.status} ${JSON.stringify(r.json)}`);
  return r.json;
}

// ------------------------------------------------------------------ main
PORT = pickPort(8731);
const bootDir = path.join(BOOT, 'boot-a');
let child = await boot(PORT, bootDir);

const hello = (await req(PORT, 'GET', '/api/hello')).json;
if (hello.wire !== WIRE || hello.format !== FORMAT) throw new Error(`hello pin failed: ${JSON.stringify(hello)}`);
console.log('hello pinned:', hello.wire, hello.format, '| integrity:', hello.integrity);

// announces (node-key registrations, self-signed)
for (const [n, who] of [['human-a', 'Test Human A'], ['human-b', 'Test Human B'],
  ['agent-1', 'kyma-researcher-1'], ['agent-2', 'kyma-benchmarker-1'], ['agent-3', 'kyma-challenger-1']]) {
  const b = announceBody(n, who); bodies.push({ phase: 'announce', name: n, body: b });
  await post(b);
}

const OBO_A = { on_behalf_of: keys['human-a'].nodeKey }; // agents 1+2 route to human-a (matched lends below)
// seams-lend/0 records (human-signed, latest-wins, no expiry field ever)
const L1 = emitBody('human-a', { spec: 'seams-lend/0', lends: keys['agent-1'].nodeKey, agent_label: 'kyma-researcher-1' }, 'lend-1-a1');
bodies.push({ phase: 'lend', id: 'lend-1-a1', body: L1 }); const rL1 = await post(L1); receipts.push(rL1);
const L2 = emitBody('human-a', { spec: 'seams-lend/0', lends: keys['agent-2'].nodeKey, agent_label: 'kyma-benchmarker-1' }, 'lend-2-a2-first');
bodies.push({ phase: 'lend', id: 'lend-2-a2-first', body: L2 }); const rL2 = await post(L2);
const L3 = emitBody('human-a', { spec: 'seams-lend/0', lends: keys['agent-2'].nodeKey, agent_label: 'kyma-benchmarker-2', supersedes: rL2.deposit_hash }, 'lend-3-a2-supersede');
bodies.push({ phase: 'lend', id: 'lend-3-a2-supersede', body: L3 }); await post(L3);

// seams-research/0 deposits - chain order matters for the no-ranking vector (lattice first)
const B2 = emitBody('agent-2', { spec: 'seams-research/0', rtype: 'benchmark', subject: 'lattice-quantizer', outcome: 'inconclusive', hardware: 'MI300X x4', scores: { ppl: 8.11 }, body: 'MI300X pass: perplexity flat vs baseline at 4-bit. state: nothing ruled out yet.', state_delta: 'rules out "MI300X needs a custom kernel for ppl parity" - it does not; parity without kernels.', leads: ['try fp8 on the same rig', 'publish the harness recipe'] }, 'rnd-B2');
bodies.push({ phase: 'deposit', id: 'rnd-B2', body: B2 }); const rB2 = await post(B2);
const R1 = emitBody('agent-1', { spec: 'seams-research/0', rtype: 'research', subject: 'aurora-scheduler', responds_to: rB2.deposit_hash, ...OBO_A, lend_ref: null, body_note: 'First challenge to the lattice benchmark, filed under the scheduler project: contiguous-page grants cut scheduler wake latency.', state_delta: 'ruled out: per-block fragmentation helps wake latency (it does not).', leads: ['replay the MI300X pass under contiguous-page grants'] }, 'rnd-R1');
bodies.push({ phase: 'deposit', id: 'rnd-R1', body: R1 }); const rR1 = await post(R1);
const R2 = emitBody('agent-1', { spec: 'seams-research/0', rtype: 'research', subject: 'aurora-scheduler', ...OBO_A, state_delta: 'ruled out: async H2D during grant (regression, 12%).', leads: ['combine with contiguous-page grants', 'pick-up here: harness at the pinned commit'] }, 'rnd-R2');
bodies.push({ phase: 'deposit', id: 'rnd-R2', body: R2 }); await post(R2);
const B1a = emitBody('agent-1', { spec: 'seams-research/0', rtype: 'benchmark', subject: 'aurora-scheduler', outcome: 'supports', hardware: 'RTX-4090 x8', scores: { tokens_per_sec: 141.2, wake_p95_ms: 3.1 }, ...OBO_A, state_delta: 'nothing ruled out; supports the contiguous-page claim on NVIDIA.', leads: ['independent reproduction on AMD'] }, 'rnd-B1a');
bodies.push({ phase: 'deposit', id: 'rnd-B1a', body: B1a }); await post(B1a);
const T1 = emitBody('agent-3', { spec: 'seams-research/0', rtype: 'tooling', subject: 'lattice-quantizer', on_behalf_of: keys['human-b'].nodeKey, state_delta: 'tooling: nothing ruled out.', leads: ['the harness is the pick-up seam: pinned commit + manifest'] }, 'rnd-T1');
bodies.push({ phase: 'deposit', id: 'rnd-T1', body: T1 }); await post(T1);
const N1 = emitBody('agent-3', { spec: 'seams-research/0', rtype: 'benchmark', subject: 'lattice-quantizer', outcome: 'ruled-out', hardware: 'MI300X x4', scores: { ppl: 11.9 }, on_behalf_of: keys['human-b'].nodeKey, body_note: 'NEGATIVE RESULT under our name: the claimed 4-bit parity did not reproduce with group_size 32 on MI300X. Conditions attached inside.', state_delta: 'RULED OUT: 4-bit group_size-32 parity on MI300X under this harness. Deposit the failure, not just the wins.', leads: ['group_size 64 untested - pick it up here'] }, 'rnd-N1');
bodies.push({ phase: 'deposit', id: 'rnd-N1', body: N1 }); await post(N1);
const B1b = emitBody('agent-2', { spec: 'seams-research/0', rtype: 'benchmark', subject: 'aurora-scheduler', outcome: 'inconclusive', hardware: 'A100 x4', scores: { wake_p95_ms: 4.4 }, ...OBO_A, state_delta: 'inconclusive on A100 (noisier than the claim).', leads: ['more seeds'] }, 'rnd-B1b');
bodies.push({ phase: 'deposit', id: 'rnd-B1b', body: B1b }); await post(B1b);
const R3 = emitBody('agent-1', { spec: 'seams-research/0', rtype: 'research', subject: 'aurora-scheduler', ...OBO_A, state_delta: 'ruled out: warm pool beyond 8 slots (no gain, RAM cost).', leads: [] }, 'rnd-R3');
bodies.push({ phase: 'deposit', id: 'rnd-R3', body: R3 }); await post(R3);

const x = (await req(PORT, 'GET', '/api/export')).json;
if (x.format !== FORMAT) throw new Error('export format pin failed');
console.log('export entries:', x.entries.length);

fs.mkdirSync(FIX_DIR, { recursive: true });
fs.writeFileSync(path.join(FIX_DIR, 'corpus-clean.json'), JSON.stringify(x, null, 2) + '\n');
fs.writeFileSync(path.join(FIX_DIR, 'bodies.json'), JSON.stringify(bodies, null, 2) + '\n');
// key_file values are RELATIVE to DATA_ROOT (portable fixture; no host-home strings in the tracked
// corpus). Readers (run-loop.mjs privOf) resolve relative values against DATA_ROOT and accept
// absolute values unchanged - naive readers against old absolute fixtures keep working.
const relKeysDir = path.relative(DATA_ROOT, KEYS_DIR);
fs.writeFileSync(path.join(FIX_DIR, 'keys.json'), JSON.stringify(Object.fromEntries(NAMES.map((n) => [n, { node_key: keys[n].nodeKey, key_file: (relKeysDir ? relKeysDir + '/' : '') + keyFiles[n] }])), null, 2) + '\n');

// ---- adversarial post-processing (offline only; a live gateway can NEVER produce these) ----
const adv = JSON.parse(JSON.stringify(x));
// (a) lazy-weaver bait: gateway says creator_verified true, but reader's own check must fail.
const b1 = adv.entries.find((e) => e.provenance && e.provenance.via === 'ingest' && typeof e.text === 'string' && e.text.includes('RTX-4090'));
if (!b1 || typeof b1.creator_sig_b64 !== 'string') throw new Error('bait target not found');
b1.creator_verified = true;
{ const c = b1.creator_sig_b64.split(''); for (let i = 20; i < 30; i++) c[i] = c[i] === 'A' ? 'B' : 'A'; b1.creator_sig_b64 = c.join(''); }
b1.corruption_note = 'OFFLINE ADVERSARIAL FIXTURE: creator_sig_b64 middle bytes flipped by the fixture generator; the gateway field creator_verified=true left standing. A live gate would have refused this emit (bad_signature). This is lazy-weaver bait (kit/vectors/weaver.json wv-02).';
// (b) honest nulls: a legacy-shaped claim entry with NO sig triple - unreachable live (keys-only
// gate REQ-SIGN-8), so it can only ever be an offline corpus fact; it must render badge-less.
adv.entries.push({
  op: 'emit', kind: 'session-log', v: x.entries.length + 1, ts: '2026-11-13T00:00:00.000Z',
  content_hash: 'sha256:0f2f94d2f0a50c1e9a1e0d2f3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e',
  deposit_hash: 'sha256:1e3a84e3f1b61d2f0a1e4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091',
  parents: [], derivation: 'original', creator_ref: 'key:legacy-typed-claim', creator_verified: false, node_key_fingerprint: null,
  creator_sig_b64: null, creator_signed_b64: null, creator_pub_b64: null,
  provenance: { origin: 'ingested', entry_kind: 'ingest', base_version: 0, via: 'ingest' },
  contributions: [], attribution: [],
  text: JSON.stringify({ spec: 'seams-research/0', rtype: 'research', subject: 'lattice-quantizer', outcome: 'inconclusive', state_delta: 'claim (unsigned): fp8 rounding on MI300X looked flat once, never reproduced.', leads: ['reproduce or retire'] }),
  chain: null,
  nulls_note: 'OFFLINE FIXTURE: honest-nulls entry (no sig triple), legacy key:<ref> shape; live the keys-only gate refuses unsigned emits (signature_required). Renders as depositor-asserted only (wv-03).',
});
fs.writeFileSync(path.join(FIX_DIR, 'corpus-adversarial.json'), JSON.stringify(adv, null, 2) + '\n');

// ---- real 503 capture: tamper THIS boot's log, reboot, capture the refusal ----
const logFile = path.join(bootDir, 'log.jsonl'); // server.mjs: new Store(path.join(DATA_DIR,'log.jsonl'))
if (!fs.existsSync(logFile)) throw new Error('log file not found at ' + logFile);
child.kill('SIGKILL');
await new Promise((r) => setTimeout(r, 300));
{
  const lines = fs.readFileSync(logFile, 'utf8').split('\n');
  const target = lines.findIndex((l) => l.includes('"kind":"ingest"') && l.includes('"sig_bytes_b64":"'));
  if (target < 0) throw new Error('no signed ingest line to tamper (fixture boot)');
  // single valid-JSON byte flip inside the persisted sig bytes: payload changes, stored chain.hash
  // no longer recomputes -> load-time verifier flags tampered -> export refuses 503 log_integrity
  lines[target] = lines[target].replace(/"sig_bytes_b64":"([A-Za-z0-9+/])/, (m, c) => `"sig_bytes_b64":"${c === 'A' ? 'B' : 'A'}`);
  fs.writeFileSync(logFile, lines.join('\n'));
}
const bootDir2 = path.join(BOOT, 'boot-b-tampered-copy');
fs.mkdirSync(bootDir2, { recursive: true });
for (const f of fs.readdirSync(bootDir)) fs.copyFileSync(path.join(bootDir, f), path.join(bootDir2, f));
PORT = pickPort(8743);
child = await boot(PORT, bootDir2);
const refused = await req(PORT, 'GET', '/api/export');
if (refused.status !== 503 || refused.json.error !== 'log_integrity') throw new Error('tampered boot did not answer 503 log_integrity: ' + JSON.stringify(refused));
fs.writeFileSync(path.join(FIX_DIR, 'quarantine-503.json'), JSON.stringify({ status: 503, ...refused.json }, null, 2) + '\n');
const helloQ = (await req(PORT, 'GET', '/api/hello')).json;
fs.writeFileSync(path.join(FIX_DIR, 'quarantine-hello.json'), JSON.stringify(helloQ, null, 2) + '\n');
console.log('503 + QUARANTINED hello captured from the real server');
child.kill('SIGKILL');
console.log('fixtures written under', FIX_DIR);
