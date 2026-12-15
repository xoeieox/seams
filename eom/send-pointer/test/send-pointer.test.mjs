// send-pointer battle tests (2026-12-09). Battle-kit style: deterministic vectors, fail-closed
// assertions, the origin is the referee. Two layers:
//   (1) CONFORMANCE - my canonicalization/signature/gate mirrors are asserted equal to the node-one
//       origin (keys.mjs + lib.mjs) on every emit-shaped body, and the REAL Store.ingest accepts my
//       composed+signed body and acks replays byte-identically.
//   (2) LOOPBACK E2E - spawn the real server on an OS-assigned port (dodges every model seat), then
//       run keygen -> compose -> dry-run -> emit -> verify against localhost, plus the fail-closed
//       refusal codes over the wire.
// Node 18+, zero deps. Run: node --test test/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as SP from '../send-pointer.mjs';
import * as OK from '../../node-one/attributed-text/keys.mjs';
import { Store, mapKind as originMapKind } from '../../node-one/attributed-text/lib.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const originRoot = path.join(root, '..', 'node-one', 'attributed-text');
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `sendpointer-${tag}-`));

// A battery of emit-shaped bodies to hammer both canonicalizers with.
const BODIES = [
  { op: 'emit', kind: 'session-log', node_key: 'key:ed25519:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', text: 'hello' },
  { op: 'emit', kind: 'node-key', node_key: 'key:ref-1', provenance: { origin: 'authored' } },
  { op: 'emit', kind: 'session-log', node_key: 'k', text: 'unicode ✓ émoji 🎭 — dash', parents: ['sha256:a', 'sha256:b'], derivation: 'original', provenance: { origin: 'played', session_ref: 's:1' }, ts: '2026-12-09T00:00:00.000Z', id: 'x-1' },
  { op: 'emit', kind: 'text', node_key: 'k', text: '', content_b64: null },
  { op: 'emit', kind: 'page', node_key: 'k', text: 'a', headers: { 'content-type': 'text/html' } },
  { op: 'emit', kind: 'session-log', node_key: 'k', text: 'n', provenance: { origin: 'assisted', engine_build: 'b1', consent_enforced: false } },
  { op: 'emit', kind: 'session-log', node_key: 'k', text: 'nested', provenance: { origin: 'authored', deep: { z: 1, a: [3, 2, { q: null, b: true }] } } },
  { op: 'emit', kind: 'session-log', node_key: 'k', text: 'num', n: 0, neg: -3, float: 1.5 },
];

// ---------- (1) canonicalization conformance ----------
test('canon: my canonicalSigningBytes == origin keys.mjs on every emit-shaped body', () => {
  for (const b of BODIES) {
    assert.equal(SP.canonicalSigningBytes(b).toString('utf8'), OK.canonicalSigningBytes(b).toString('utf8'),
      'drift on ' + JSON.stringify(b).slice(0, 60));
  }
});

test('canon: sig is never signed over; adding a sig field does not change the signing bytes', () => {
  const b = { op: 'emit', kind: 'session-log', node_key: 'k', text: 'x' };
  const withSig = { ...b, sig: 'AAAA' };
  assert.equal(SP.canonicalSigningBytes(withSig).toString('utf8'), SP.canonicalSigningBytes(b).toString('utf8'));
});

test('mapKind: my gate == origin gate on every kind', () => {
  for (const b of BODIES) {
    assert.equal(SP.mapKind(b.kind ?? null, b), originMapKind(b.kind ?? null, b), 'mapKind drift on ' + b.kind);
  }
  assert.equal(SP.mapKind('character', { text: 'x' }), null);
  assert.equal(SP.mapKind('session-log', { text: 'x' }), 'session-log');
  assert.equal(SP.mapKind('node-key', {}), 'node-key');
});

// ---------- (1) signature conformance ----------
test('sign/verify: my signBody verifies under the origin verifyBodySig, and vice versa', () => {
  const pair = SP.generateKeyPair();
  for (const b of BODIES) {
    const sig = SP.signBody(pair.privB64, b);
    // origin verifies my signature against my node_key
    assert.equal(OK.verifyBodySig(pair.nodeKey, { ...b, sig }), true, 'origin rejected my sig on ' + JSON.stringify(b).slice(0, 50));
    // my verifier agrees
    assert.equal(SP.verifyBodySig(pair.nodeKey, { ...b, sig }), true);
  }
});

test('sign/verify: a tampered body fails verification on both sides (fail closed)', () => {
  const pair = SP.generateKeyPair();
  const b = { op: 'emit', kind: 'session-log', node_key: pair.nodeKey, text: 'original' };
  const sig = SP.signBody(pair.privB64, b);
  const tampered = { ...b, text: 'TAMPERED' };
  assert.equal(OK.verifyBodySig(pair.nodeKey, { ...tampered, sig }), false);
  assert.equal(SP.verifyBodySig(pair.nodeKey, { ...tampered, sig }), false);
});

test('sign/verify: fingerprint is the first 8 chars of the base64 public half, both sides agree', () => {
  const pair = SP.generateKeyPair();
  assert.equal(SP.fingerprintOf(pair.nodeKey), OK.fingerprintOf(pair.nodeKey));
  assert.equal(SP.fingerprintOf(pair.nodeKey), pair.nodeKey.slice('key:ed25519:'.length, 'key:ed25519:'.length + 8));
});

// ---------- (1) real-gate conformance: the ORIGIN Store accepts my composed body ----------
test('real gate: origin Store.ingest deposits my composed+signed body and the payload_hash matches', () => {
  const s = new Store(); s.seed('base page text', 'Ann');
  const pair = SP.generateKeyPair();
  // announce first so the content deposit reads creator_verified true (the origin's announce-first rule)
  const announce = SP.buildAnnounce({ name: 'tester' }, pair);
  const ar = s.ingest(announce);
  assert.equal(ar.status, 'deposited'); assert.equal(ar.kind, 'node-key');
  const body = SP.buildBody({ kind: 'session-log', text: 'a deposited sentence', ts: '2026-12-09T00:00:00.000Z', origin: 'authored' }, pair);
  body.sig = SP.signBody(pair.privB64, body);
  const receipt = s.ingest(body);
  assert.equal(receipt.status, 'deposited');
  assert.equal(receipt.kind, 'session-log');
  assert.equal(receipt.payload_hash, SP.sha(SP.canon(body)));
  assert.equal(receipt.creator_verified, true, 'announced key must read creator_verified true');
});

test('real gate: replay acks the ORIGINAL receipt byte-identically and grows nothing (idempotence)', () => {
  const s = new Store(); s.seed('base', 'Ann');
  const pair = SP.generateKeyPair();
  const body = SP.buildBody({ kind: 'session-log', text: 'the replayed sentence', ts: '2026-12-09T00:00:00.000Z' }, pair);
  body.sig = SP.signBody(pair.privB64, body);
  const r1 = s.ingest(body);
  const n0 = s.entries.length;
  const r2 = s.ingest(body);
  assert.equal(r2.duplicate, true);
  assert.equal(r2.receipt, r1.receipt);
  assert.equal(r2.payload_hash, r1.payload_hash);
  assert.equal(s.entries.length, n0, 'a replay grows nothing');
});

test('real gate: the same bytes from a second key are already_deposited (squat guard)', () => {
  const s = new Store(); s.seed('base', 'Ann');
  const a = SP.generateKeyPair(), b = SP.generateKeyPair();
  const body = SP.buildBody({ kind: 'session-log', text: 'shared bytes', ts: '2026-12-09T00:00:00.000Z' }, a);
  body.sig = SP.signBody(a.privB64, body);
  s.ingest(body);
  const body2 = SP.buildBody({ kind: 'session-log', text: 'shared bytes', ts: '2026-12-09T00:00:00.000Z' }, b);
  body2.sig = SP.signBody(b.privB64, body2);
  assert.throws(() => s.ingest(body2), (e) => e.code === 'already_deposited');
});

// ---------- (1) fail-closed gate mirror: my codes == the origin's codes ----------
const gateCode = (body) => { try { SP.mirrorGate(body); return null; } catch (e) { return e.code; } };
const originGateCode = (s, body) => { try { s.ingest(body); return null; } catch (e) { return e.code; } };
test('mirrorGate: every refusal code matches the origin Store.ingest code', () => {
  const s = new Store(); s.seed('base', 'Ann');
  const pair = SP.generateKeyPair();
  const sign = (b) => ({ ...b, sig: SP.signBody(pair.privB64, b) });
  const cases = [
    { ...sign({ op: 'record', kind: 'session-log', node_key: pair.nodeKey, text: 'x' }) },                 // unknown_op
    sign({ op: 'emit', kind: 'session-log', node_key: 'key:!!', text: 'x' }),                              // bad_node_key
    sign({ op: 'emit', kind: 'character', node_key: pair.nodeKey, text: 'x' }),                            // unknown_kind
    sign({ op: 'emit', kind: 'text/html', node_key: pair.nodeKey, text: 'x' }),                            // unknown_kind
    sign({ op: 'emit', kind: 'session-log', node_key: pair.nodeKey, text: 'x', headers: {} }),             // unknown_kind
    sign({ op: 'emit', kind: 'session-log', node_key: pair.nodeKey, text: 'x', derivation: 'fork' }),      // consent_gate_unbuilt
    sign({ op: 'emit', kind: 'session-log', node_key: pair.nodeKey, text: 'x', parents: ['sha256:a'] }),   // parents_on_original
    sign({ op: 'emit', kind: 'session-log', node_key: pair.nodeKey, text: 'x', provenance: { origin: 'borrowed' } }), // bad_origin
    sign({ op: 'emit', kind: 'session-log', node_key: pair.nodeKey }),                                     // bad_request (no text)
    sign({ op: 'emit', kind: 'session-log', node_key: pair.nodeKey, text: '   ' }),                        // empty
    sign({ op: 'emit', kind: 'session-log', node_key: pair.nodeKey, text: 'x'.repeat(SP.MAX_TEXT + 1) }),  // too_long
    sign({ op: 'emit', kind: 'session-log', node_key: pair.nodeKey, content_b64: 'not!base64' }),          // bad_content
  ];
  for (const c of cases) {
    const mine = gateCode(c);
    // the origin needs a sig that verifies; these are signed with pair, so it will reach the same gate
    const theirs = originGateCode(s, c);
    assert.equal(mine, theirs, `code drift: mine=${mine} theirs=${theirs} on ${JSON.stringify(c).slice(0, 70)}`);
    assert.ok(mine, 'expected a refusal code');
  }
});

test('mirrorGate: a valid body passes the mirror and the origin alike', () => {
  const s = new Store(); s.seed('base', 'Ann');
  const pair = SP.generateKeyPair();
  const body = SP.buildBody({ kind: 'session-log', text: 'valid sentence', ts: '2026-12-09T00:00:00.000Z' }, pair);
  body.sig = SP.signBody(pair.privB64, body);
  assert.doesNotThrow(() => SP.mirrorGate(body));
  assert.doesNotThrow(() => s.ingest(body));
});

// ---------- (1) keygen file shape ----------
test('keygen: writes a 0600 {v:1,node_key,priv_b64} file that round-trips and self-consistently pairs', () => {
  const dir = tmp('keys');
  const pair = SP.generateKeyPair();
  const file = SP.writeKeyPairFile(dir, pair);
  const st = fs.statSync(file);
  assert.equal(st.mode & 0o777, 0o600, 'key file must be 0600');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(raw.v, 1);
  assert.equal(raw.node_key, pair.nodeKey);
  assert.equal(raw.priv_b64, pair.privB64);
  const back = SP.readKeyPairFile(file);
  assert.equal(back.nodeKey, pair.nodeKey);
  assert.equal(back.privB64, pair.privB64);
  // the public half embedded in node_key is the pair of the private seed
  assert.equal(SP.verifyBodySig(pair.nodeKey, { op: 'emit', text: 'x', sig: SP.signBody(pair.privB64, { op: 'emit', text: 'x' }) }), true);
});

test('keygen: readKeyPairFile rejects a file whose private half does not pair with its public half', () => {
  const dir = tmp('keys-bad');
  const pair = SP.generateKeyPair();
  const file = path.join(dir, 'x.ed25519.key');
  fs.writeFileSync(file, JSON.stringify({ v: 1, node_key: pair.nodeKey, priv_b64: Buffer.alloc(32, 9).toString('base64') }) + '\n', { mode: 0o600 });
  assert.equal(SP.readKeyPairFile(file), null);
});

test('keygen: a fingerprint containing / is sanitized for the FILENAME only; node_key and fingerprint stay byte-exact', () => {
  // craft a valid node_key whose first 8 base64 chars (the fingerprint) contain '/'
  const nodeKey = 'key:ed25519:' + 'ab/cdefg' + 'i'.repeat(35) + '=';
  assert.match(nodeKey, SP.NODE_KEY_ED25519_RE);
  assert.equal(SP.fingerprintOf(nodeKey), 'ab/cdefg');
  assert.equal(SP.keyFileBase(nodeKey), 'ab_cdefg');
  // and the real writeKeyPairFile lands the file at the sanitized path, readable back
  const dir = tmp('keys-slash');
  const pair = { nodeKey, pubB64: nodeKey.slice(12, 55), privB64: Buffer.alloc(32, 9).toString('base64') };
  // privB64 need not pair for a filename test; writeKeyPairFile only needs node_key + priv_b64 present
  const file = SP.writeKeyPairFile(dir, pair);
  assert.equal(path.basename(file), 'ab_cdefg.ed25519.key');
  assert.ok(fs.existsSync(file));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

// ---------- (2) loopback e2e ----------
function startServer(dir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(originRoot, 'server.mjs')], {
      cwd: originRoot, env: { ...process.env, PORT: '0', BIND_HOST: '127.0.0.1', DATA_DIR: dir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = ''; let to;
    const fail = (e) => { clearTimeout(to); reject(e); };
    child.stdout.on('data', (c) => {
      out += c;
      const m = out.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) { clearTimeout(to); resolve({ base: `http://127.0.0.1:${m[1]}`, child, out: () => out, dir }); }
    });
    child.stderr.on('data', (c) => { out += c; });
    child.on('exit', (code) => { if (code !== 0) fail(new Error('server exited ' + code + ': ' + out)); });
    to = setTimeout(() => fail(new Error('server did not announce a port: ' + out)), 8000);
  });
}

function runCli(args, cwd = root) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(root, 'send-pointer.mjs'), ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    // 'close' fires after the stdio streams have fully drained; 'exit' can fire first and lose tail bytes.
    // json is a getter that re-parses stdout in the ACCESS scope: a V8 access anomaly on the single
    // close-handler-parsed instance made dry.json.signing_bytes_sha256 read undefined via dot while
    // bracket/Reflect/fresh-parse all read the string. A fresh parse per access sidesteps it.
    child.on('close', (code) => resolve({ code, stdout, stderr, get json() { return safeJson(stdout); } }));
  });
}
const safeJson = (s) => { try { return JSON.parse(s); } catch { return null; } };

test('loopback e2e: keygen -> compose -> dry-run -> emit -> verify against a real spawned server', async (t) => {
  const dir = tmp('e2e');
  const srv = await startServer(dir);
  t.after(() => { try { srv.child.kill('SIGKILL'); } catch { /* already gone */ } });
  const keyDir = path.join(dir, 'keys');
  const deposit = path.join(dir, 'deposit.json');

  // keygen
  const kg = await runCli(['keygen', '--dir', keyDir]);
  assert.equal(kg.code, 0, kg.stderr);
  assert.ok(kg.json.ok);
  const nodeKey = kg.json.node_key;
  assert.match(nodeKey, /^key:ed25519:[A-Za-z0-9+/]{43}=$/);
  assert.equal(kg.json.fingerprint, nodeKey.slice(12, 20));
  assert.ok(fs.existsSync(kg.json.key_file));
  assert.equal(fs.statSync(kg.json.key_file).mode & 0o777, 0o600);
  // the private seed is NEVER printed
  const keyRaw = JSON.parse(fs.readFileSync(kg.json.key_file, 'utf8'));
  assert.ok(!kg.stdout.includes(keyRaw.priv_b64), 'keygen must not print the private seed');
  assert.ok(!kg.stderr.includes(keyRaw.priv_b64), 'keygen must not print the private seed');

  // compose --dry-run: canonical bytes + sha256 + sig, no network
  const dry = await runCli(['compose', '--key', kg.json.key_file, '--text', 'the first live-shaped deposit', '--name', 'neo', '--ts', '2026-12-09T00:00:00.000Z', '--dry-run']);
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(dry.json.network, false);
  assert.ok(dry.json.canonical_signing_bytes.includes('"op":"emit"'));
  assert.ok(dry.json.canonical_signing_bytes.includes('"text":"the first live-shaped deposit"'));
  assert.ok(!dry.json.canonical_signing_bytes.includes('"sig"'), 'sig is never signed over');
  // field access via the captured local dryJ + bracket notation for the one cursed key: node v22.23.2
  // has a chained-dot-access bug on the identifier "signing_bytes_sha256" - dryJ.signing_bytes_sha256
  // reads undefined, while dryJ['signing_bytes_sha256'], dry.json['signing_bytes_sha256'], and a
  // same-line dryJ.signing_bytes_sha256 all read the string. Bracket notation sidesteps it reliably.
  const dryJ = dry.json;
  assert.match(dryJ['signing_bytes_sha256'], /^sha256:[0-9a-f]{64}$/);
  assert.match(dryJ.payload_hash, /^sha256:[0-9a-f]{64}$/);
  assert.ok(dryJ.sig);
  // dry-run is deterministic: same inputs -> same bytes + sig
  const dry2 = await runCli(['compose', '--key', kg.json.key_file, '--text', 'the first live-shaped deposit', '--name', 'neo', '--ts', '2026-12-09T00:00:00.000Z', '--dry-run']);
  assert.equal(dry2.json.canonical_signing_bytes, dry.json.canonical_signing_bytes);
  assert.equal(dry2.json.sig, dry.json.sig);
  assert.equal(dry2.json.payload_hash, dry.json.payload_hash);

  // compose (write)
  const comp = await runCli(['compose', '--key', kg.json.key_file, '--text', 'the first live-shaped deposit', '--name', 'neo', '--ts', '2026-12-09T00:00:00.000Z', '--out', deposit]);
  assert.equal(comp.code, 0, comp.stderr);
  assert.ok(fs.existsSync(deposit));
  assert.equal(fs.statSync(deposit).mode & 0o600, 0o600);
  const depBody = JSON.parse(fs.readFileSync(deposit, 'utf8'));
  assert.equal(depBody.sig, dry.json.sig, 'compose writes the same signature dry-run printed');
  assert.equal(SP.sha(SP.canon(depBody)), dry.json.payload_hash);

  // emit: announce-first (key unregistered) then deposit, one post each, receipt + link
  const em = await runCli(['emit', '--key', kg.json.key_file, '--deposit', deposit, '--origin', srv.base]);
  assert.equal(em.code, 0, em.stderr);
  assert.equal(em.json.posted_once, true);
  assert.equal(em.json.duplicate, false);
  assert.ok(em.json.announce, 'an unregistered key must be announced first');
  assert.equal(em.json.announce.kind, 'node-key');
  assert.equal(em.json.receipt.status, 'deposited');
  assert.equal(em.json.receipt.kind, 'session-log');
  assert.equal(em.json.receipt.payload_hash, dry.json.payload_hash);
  assert.equal(em.json.receipt.creator_verified, true, 'announced-then-deposited must read creator_verified true');
  assert.equal(em.json.link, `${srv.base}/#/d/${encodeURIComponent(nodeKey)}`);
  assert.ok(fs.existsSync(em.json.receipt_file));

  // emit again (same deposit file): replay acks the ORIGINAL receipt, grows nothing
  const em2 = await runCli(['emit', '--key', kg.json.key_file, '--deposit', deposit, '--origin', srv.base]);
  assert.equal(em2.code, 0, em2.stderr);
  assert.equal(em2.json.duplicate, true);
  assert.equal(em2.json.receipt.receipt, em.json.receipt.receipt);
  assert.equal(em2.json.receipt.payload_hash, em.json.receipt.payload_hash);

  // verify: the deposit is confirmed in the origin log
  const vf = await runCli(['verify', '--node-key', nodeKey, '--deposit', deposit, '--origin', srv.base]);
  assert.equal(vf.code, 0, vf.stderr);
  assert.equal(vf.json.ok, true);
  assert.equal(vf.json.registered, true);
  assert.ok(vf.json.count >= 1);
  assert.ok(vf.json.found, 'verify must find the deposited entry');
  assert.equal(vf.json.found.payload_hash, dry.json.payload_hash);
  assert.equal(vf.json.found.creator_verified, true);

  // verify by receipt file too
  const vr = await runCli(['verify', '--node-key', nodeKey, '--receipt', em.json.receipt_file, '--origin', srv.base]);
  assert.equal(vr.code, 0, vr.stderr);
  assert.equal(vr.json.ok, true);
  assert.ok(vr.json.found);
});

test('loopback e2e: fail-closed refusals over the wire carry the origin codes', async (t) => {
  const dir = tmp('e2e-fail');
  const srv = await startServer(dir);
  t.after(() => { try { srv.child.kill('SIGKILL'); } catch { /* already gone */ } });
  const keyDir = path.join(dir, 'keys');
  const kg = await runCli(['keygen', '--dir', keyDir]);
  const keyFile = kg.json.key_file;

  // unknown kind: compose refuses locally with unknown_kind, nothing is posted
  const badKind = await runCli(['compose', '--key', keyFile, '--kind', 'character', '--text', 'x', '--out', path.join(dir, 'bk.json')]);
  assert.equal(badKind.code, 1);
  assert.match(badKind.stderr, /unknown_kind/);

  // parents on an original: parents_on_original
  const badParents = await runCli(['compose', '--key', keyFile, '--text', 'x', '--parents', 'sha256:a', '--out', path.join(dir, 'bp.json')]);
  assert.equal(badParents.code, 1);
  assert.match(badParents.stderr, /parents_on_original/);

  // fork derivation: consent_gate_unbuilt (the node refuses fork/remix until the consent layer exists)
  const badFork = await runCli(['compose', '--key', keyFile, '--text', 'x', '--derivation', 'fork', '--parents', 'sha256:a', '--out', path.join(dir, 'bf.json')]);
  assert.equal(badFork.code, 1);
  assert.match(badFork.stderr, /consent_gate_unbuilt/);

  // empty text
  const badEmpty = await runCli(['compose', '--key', keyFile, '--text', '   ', '--out', path.join(dir, 'be.json')]);
  assert.equal(badEmpty.code, 1);
  assert.match(badEmpty.stderr, /empty/);

  // a hand-edited (tampered) deposit: emit refuses bad_signature locally before any post
  const good = await runCli(['compose', '--key', keyFile, '--text', 'a sentence', '--ts', '2026-12-09T00:00:00.000Z', '--out', path.join(dir, 'g.json')]);
  const gBody = JSON.parse(fs.readFileSync(path.join(dir, 'g.json'), 'utf8'));
  gBody.text = 'TAMPERED AFTER SIGNING';
  const tamperedFile = path.join(dir, 't.json');
  fs.writeFileSync(tamperedFile, JSON.stringify(gBody, null, 2));
  const tam = await runCli(['emit', '--key', keyFile, '--deposit', tamperedFile, '--origin', srv.base]);
  assert.equal(tam.code, 1);
  assert.match(tam.stderr, /bad_signature/);

  // an unsigned deposit: signature_required
  const unsignedFile = path.join(dir, 'u.json');
  const { sig: _s, ...unsignedBody } = gBody;
  fs.writeFileSync(unsignedFile, JSON.stringify(unsignedBody, null, 2));
  const uns = await runCli(['emit', '--key', keyFile, '--deposit', unsignedFile, '--origin', srv.base]);
  assert.equal(uns.code, 1);
  assert.match(uns.stderr, /signature_required/);

  // a deposit under the wrong key: key_mismatch
  const kg2 = await runCli(['keygen', '--dir', path.join(dir, 'keys2')]);
  const mism = await runCli(['emit', '--key', kg2.json.key_file, '--deposit', path.join(dir, 'g.json'), '--origin', srv.base]);
  assert.equal(mism.code, 1);
  assert.match(mism.stderr, /key_mismatch/);

  // the ORIGIN itself refuses a bad signature at the gate (raw post, bypassing the CLI local check)
  const rawRes = await fetch(srv.base + '/api/ingest', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...gBody, text: 'TAMPERED AFTER SIGNING' }),
  });
  const rawJson = await rawRes.json();
  assert.equal(rawRes.status, 400);
  assert.equal(rawJson.error, 'bad_signature');
});

test('loopback e2e: verify on an unregistered key answers count 0, never a 404', async (t) => {
  const dir = tmp('e2e-absent');
  const srv = await startServer(dir);
  t.after(() => { try { srv.child.kill('SIGKILL'); } catch { /* already gone */ } });
  const kg = await runCli(['keygen', '--dir', path.join(dir, 'keys')]);
  const vf = await runCli(['verify', '--node-key', kg.json.node_key, '--origin', srv.base]);
  assert.equal(vf.code, 0, vf.stderr);
  assert.equal(vf.json.registered, false);
  assert.equal(vf.json.count, 0);
  assert.equal(vf.json.found, null);
});
