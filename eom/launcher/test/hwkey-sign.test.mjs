// Battery for the poster-ceremony `sign` verb (spec seams-launcher-sign-verb-v0, bound 2026-12-07,
// gate_run_id 7354ae9a). RED-FIRST: every row here describes behavior that must exist before the
// ceremony can ship; the three council-folded observables are instrumented, not decorative:
//   (1) INSTRUMENTED rehash-before-touch falsifier — the shim call-counter proves the sign-9a
//       invocation count is ZERO when the received bytes do not match the declared digest
//       (Erah's physical touch is never burned on invalid bytes);
//   (2) loopback-vs-tailnet parity proven by CALL-COUNT + structural branch-coverage: zero
//       location-branching tokens survive comment-stripping in the sign layer, and identical
//       requests produce byte-identical spawn invocations, exactly one per request;
//   (3) record distinctness — the emitted `sign` record is structurally distinct from the
//       `sign-version` custody-ledger record (collision guard between the two ceremonies).
// No physical key anywhere: the ceremony CLI is driven through a fake-python shim (the family's
// established CI pattern). The real-key acceptance is Erah's touch ceremony on Accelerator.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { HWKEY_ACTIONS, validateHwkey } from '../hwkey-core.mjs';
import {
  sha256Hex, fingerprintPubkey, validateSignBundle, signRecord,
  PINNED_PUBKEY_HEX, PINNED_FINGERPRINT, SIGN_RECORD_KIND, SIGN_CEREMONY,
} from '../hwkey-sign-core.mjs';
import { runSign } from '../hwkey-sign.mjs';
import { CHILD_ENV_ALLOWLIST } from '../hwkey-sidecar.mjs';
import { serve, killed, jfetch, POSTJ, LAUNCHER, tmp } from './helpers.mjs';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const HEX64A = 'b642d75153c18f51131c7142801eb4702e1ec977e9ce3ab40b29986c62f84d12'; // the pinned custody key
const fpOf = (hex) => crypto.createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex').slice(0, 32);

const PAYLOAD = Buffer.from(JSON.stringify({ content_id: 'post:hello-world-0001', venues: ['lapis/venue-a'], text: 'the first genuine post' }), 'utf8');
const DIGEST = crypto.createHash('sha256').update(PAYLOAD).digest('hex');
const goodBundle = () => ({
  payload_b64: PAYLOAD.toString('base64'),
  content_id: 'post:hello-world-0001',
  declared_digest: DIGEST,
  pubkey_hex: HEX64A,
  pinned_fingerprint: PINNED_FINGERPRINT,
});

// ------------------------------------------------------------------ fake ceremony CLI shim
// Mirrors the hwkey-sidecar shim doctrine: a `python3` the battery alone spawns (argv shape
// `python -m zephyr.hwkey ...`), recording EVERY invocation to calls.jsonl (the spy counters
// read this) and the child env to env.json. Modes let rows exercise timeout/touch/malformed paths.
function fakeSigner(mode = {}) {
  const dir = fs.mkdtempSync(path.join(tmp('signshim-'), 'x'));
  fs.mkdirSync(path.join(dir, 'zephyr'));
  fs.writeFileSync(path.join(dir, 'zephyr', 'hwkey.py'), '# marker only - the shim never imports zephyr\n');
  const callsFile = path.join(dir, 'calls.jsonl');
  const envFile = path.join(dir, 'env.json');
  const orphanFile = path.join(dir, 'orphan.pid');
  const signer = [
    '#!/usr/bin/env node',                                            // direct node exec: no shell, no shell-injected env (PWD/SHLVL) can pollute the allowlist census
    'const fs = require("node:fs");',
    `const CALLS = ${JSON.stringify(callsFile)};`,
    `const ENVF = ${JSON.stringify(envFile)};`,
    `const ORPHAN = ${JSON.stringify(orphanFile)};`,
    'const argv = process.argv.slice(2);',
    'fs.appendFileSync(CALLS, JSON.stringify({ argv, cwd: process.cwd() }) + "\\n");',
    'fs.writeFileSync(ENVF, JSON.stringify(process.env));',
    mode.hang
      ? 'const { spawn } = require("node:child_process");'
      : '',
    mode.hang
      ? 'const gc = spawn(process.execPath, ["-e", "setTimeout(()=>{},120000)"], { stdio: "ignore" });'
      : '',
    mode.hang ? 'fs.writeFileSync(ORPHAN, String(gc.pid));' : '',
    mode.hang ? 'setTimeout(() => {}, 120000);' : '',
    mode.failtouch
      ? 'process.stderr.write("CKR_USER_NOT_LOGGED_IN: rv 0x101 - the key was never touched"); process.exit(1);'
      : '',
    mode.malformed ? 'console.log("the CLI spoke prose, not json");' : '',
    mode.malformed ? 'process.exit(0);' : '',
    `console.log(JSON.stringify({ ok: true, action: "sign-9a", serial: ${JSON.stringify(mode.serial || '28604731')},` +
    ` pubkey_hex: ${JSON.stringify(mode.pubkeyHex || HEX64A)}, signature_hex: ${JSON.stringify(mode.sig || 'cd'.repeat(64))} }));`,
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'signer.js'), signer);
  const python = path.join(dir, 'fakesigner'); // family doctrine (hwkey-core shim): NOT named python*, so the server-exit pkill sweep (python* -m zephyr.hwkey) never matches an in-flight battery child
  fs.writeFileSync(python, signer);
  fs.chmodSync(python, 0o755);
  const signCalls = () => {
    let lines = [];
    try { lines = fs.readFileSync(callsFile, 'utf8').split('\n').filter(Boolean); } catch { return []; }
    return lines.map((l) => JSON.parse(l)).filter((r) => r.argv.includes('sign-9a'));
  };
  const childEnv = () => { try { return JSON.parse(fs.readFileSync(envFile, 'utf8')); } catch { return {}; } };
  const orphanPid = () => { try { return Number(fs.readFileSync(orphanFile, 'utf8')); } catch { return null; } };
  return { dir, python, signCalls, childEnv, orphanPid, keysDir: path.join(dir, 'keys') };
}
const pidDead = async (pid) => {
  for (let i = 0; i < 40; i++) {
    try { process.kill(pid, 0); } catch { return true; }
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
};
const baseOpts = (s) => ({ python: s.python, zephyrDir: s.dir, keysDir: s.keysDir, timeoutMs: 2500, env: { PATH: process.env.PATH, HOME: process.env.HOME, ZEPHYR_HWKEY_PIN: '123456' } });

// ===================================================================== pure-core rows

test('the setup verb set gained exactly the sign verb; sign validates through the same edge', () => {
  assert.ok(HWKEY_ACTIONS.includes('sign'));
  assert.deepEqual(HWKEY_ACTIONS.filter((a) => a === 'sign').length, 1);
  assert.equal(validateHwkey('nuke', {}, {}).refusal.name, 'unknown_action', 'nuke is outside the closed verb set - the rail must refuse it'); // closed-set rail lives in the family battery
  assert.equal(validateHwkey('sign', goodBundle(), {}).refusal, undefined);
});

test('council vector (local fingerprint contract): the pinned pubkey derives the pinned fingerprint', () => {
  // Cross-repo contract test against the poster scheme (lib/sign.mjs:122-124 @ 87f3bd5):
  // sha256 over the RAW 32-byte pubkey, first 16 bytes hex. Implemented LOCALLY here - the
  // launcher checkout has no lib/sign.mjs (gate checkout af47430), so this is the pinned truth.
  assert.equal(PINNED_PUBKEY_HEX, 'b642d75153c18f51131c7142801eb4702e1ec977e9ce3ab40b29986c62f84d12');
  assert.equal(fingerprintPubkey(PINNED_PUBKEY_HEX), '0d40a055beabfbbcdb427a2c82cb34a2');
  assert.equal(PINNED_FINGERPRINT, fingerprintPubkey(PINNED_PUBKEY_HEX));
  // independent oracle: node:crypto agrees with the pure implementation
  assert.equal(fpOf(PINNED_PUBKEY_HEX), PINNED_FINGERPRINT);
});

test('the pure sha256 matches node:crypto on boundary vectors (browser-safe implementation rail)', () => {
  for (const s of ['', 'a', 'abc', 'x'.repeat(55), 'x'.repeat(56), 'x'.repeat(63), 'x'.repeat(64), 'x'.repeat(119), 'x'.repeat(1000)]) {
    const bytes = new TextEncoder().encode(s);
    const oracle = crypto.createHash('sha256').update(bytes).digest('hex');
    assert.equal(sha256Hex(bytes), oracle, 'len ' + s.length);
  }
  const raw = Buffer.from(PINNED_PUBKEY_HEX, 'hex');
  assert.equal(sha256Hex(new Uint8Array(raw)), crypto.createHash('sha256').update(raw).digest('hex'));
});

test('closed-set bundle validation: malformed payload/digest/key/fingerprint/display all refuse', () => {
  const bad = (mut, name) => {
    const b = { ...goodBundle(), ...mut };
    assert.equal(validateSignBundle(b, {}).refusal.name, name);
    assert.equal(validateHwkey('sign', b, {}).refusal.name, name);
  };
  bad({ declared_digest: 'zz' + DIGEST.slice(2) }, 'bad_digest');
  bad({ declared_digest: DIGEST.toUpperCase() }, 'bad_digest');
  bad({ declared_digest: DIGEST.slice(0, 63) }, 'bad_digest');
  bad({ pubkey_hex: 'not-hex' }, 'bad_hex');
  bad({ pinned_fingerprint: '0d40' }, 'bad_fingerprint');
  bad({ payload_b64: 'not base64!!' }, 'bad_payload');
  bad({ payload_b64: '' }, 'bad_payload');
  bad({ payload_b64: Buffer.alloc(65537).toString('base64') }, 'bad_payload');
  bad({ content_id: '' }, 'bad_content_id');
  bad({ content_id: 'x'.repeat(129) }, 'bad_content_id');
  bad({ content_id: '-leading dash' }, 'bad_content_id');
  bad({ unexpected: 'field' }, 'bad_json');
  bad({ display: { 'has space': 'x' } }, 'bad_display');
  bad({ display: { title: 'x'.repeat(201) } }, 'bad_display');
  bad({ serial: '12' }, 'bad_serial');
  // canonical base64 only: a malleable re-encoding is a malformed payload, not a rehash miss
  const loose = PAYLOAD.toString('base64').replace(/=+$/, '');
  if (loose !== PAYLOAD.toString('base64')) bad({ payload_b64: loose }, 'bad_payload');
  // a display bundle that is well-shaped validates, and stays display-only (never argv)
  const ok = validateHwkey('sign', { ...goodBundle(), display: { title: 'hello world', venue: 'lapis/venue-a' } }, {});
  assert.equal(ok.refusal, undefined);
  assert.ok(!JSON.stringify(ok.argv).includes('hello world'), 'display copy must never reach the CLI argv');
});

test('rehash gate (pure edge): the launcher hashes the received bytes ITSELF; a sender hash that lies refuses BEFORE any display-and-touch', () => {
  const lie = { ...goodBundle(), declared_digest: 'ab'.repeat(32) }; // sender hash mismatches payload
  assert.equal(validateSignBundle(lie, {}).refusal.name, 'rehash_mismatch');
  // tampered payload under an honest-looking digest
  const tampered = { ...goodBundle(), payload_b64: Buffer.from(PAYLOAD.toString('utf8') + ' ').toString('base64') };
  assert.equal(validateSignBundle(tampered, {}).refusal.name, 'rehash_mismatch');
});

test('fingerprint is a LOCAL contract: the bundle key/fingerprint pair must be self-consistent AND match the launcher pin; a self-consistent foreign pair still refuses', () => {
  const foreignHex = '11'.repeat(32);
  const selfConsistentForeign = { ...goodBundle(), pubkey_hex: foreignHex, pinned_fingerprint: fpOf(foreignHex) };
  assert.equal(validateSignBundle(selfConsistentForeign, {}).refusal.name, 'fingerprint_mismatch');
  assert.equal(validateSignBundle({ ...goodBundle(), pubkey_hex: foreignHex }, {}).refusal.name, 'fingerprint_mismatch');
  assert.equal(validateSignBundle({ ...goodBundle(), pinned_fingerprint: 'ab'.repeat(16) }, {}).refusal.name, 'fingerprint_mismatch');
});

test('I2 + record shape: the emitted sign record is asserted-only and structurally distinct from the sign-version record', () => {
  const rec = signRecord({
    content_id: 'post:hello-world-0001', digest: DIGEST, pubkey_hex: HEX64A,
    signature_hex: 'cd'.repeat(64), serial: '28604731',
  });
  assert.equal(rec.kind, SIGN_RECORD_KIND); // 'sign'
  assert.equal(rec.ceremony, SIGN_CEREMONY); // the poster publish ceremony
  assert.equal(rec.honesty, 'asserted');     // the launcher is producer only (rail 1)
  // exact-shape pin - adding/removing a field is a deliberate act, never drift
  assert.deepEqual(Object.keys(rec).sort(), ['at', 'ceremony', 'content_id', 'digest', 'honesty', 'kind', 'pubkey_fingerprint', 'pubkey_hex', 'serial', 'signature_hex'].sort());
  assert.equal(rec.pubkey_fingerprint, PINNED_FINGERPRINT);
  // the sibling hwkey-sign-version-verb-v0 custody-ledger record (bound 2026-11-19, different ceremony)
  const signVersionRecord = { kind: 'sign-version', ceremony: 'custody-ledger', honesty: 'asserted', version_id: 'v0.1.0', digest: DIGEST, pubkey_id: 'ed25519:' + 'A'.repeat(43), at: 0 };
  assert.notDeepStrictEqual(rec, signVersionRecord);
  assert.notEqual(rec.kind, signVersionRecord.kind);
  assert.notEqual(rec.ceremony, signVersionRecord.ceremony);
  assert.ok(!('version_id' in rec) && !('pubkey_id' in rec), 'the sign record must not absorb sign-version fields');
  assert.ok(!('content_id' in signVersionRecord), 'nor vice versa - neither verb subsumes the other');
  // malformed material never becomes a record
  assert.throws(() => signRecord({ content_id: 'post:x', digest: DIGEST, pubkey_hex: HEX64A, signature_hex: 'nope' }));
});

// ===================================================================== sidecar rows (shim-driven)

test('FALSIFIER 1 (instrumented, sidecar-local): rehash mismatch on the raw bytes answers rehash_mismatch with the sign invocation count == 0', async () => {
  const s = fakeSigner();
  const built = validateSignBundle(goodBundle(), {});
  // bypass the pure edge on purpose: smuggle a LYING declared digest into the signed argv (the
  // gate must live at the SPAWN side, not only at validation - argv carries the digest the raw
  // bytes are checked against).
  const di = built.argv.indexOf('--digest');
  built.argv[di + 1] = 'ab'.repeat(32);
  const r = await runSign(built, baseOpts(s));
  assert.equal(r.http, 409);
  assert.equal(r.body.error, 'rehash_mismatch');
  assert.equal(r.body.honesty, 'asserted');
  assert.equal(s.signCalls().length, 0, 'the sign-9a (touch) invocation was entered on mismatched bytes - Erah\'s touch was at risk');
  // the other smuggle shape: honest signed digest, TAMPERED raw bytes (mutation in transit).
  const s2 = fakeSigner();
  const built2 = validateSignBundle(goodBundle(), {});
  built2.payloadBytes = new Uint8Array([...built2.payloadBytes, 0x20]); // one byte appended after validation
  const r2 = await runSign(built2, baseOpts(s2));
  assert.equal(r2.http, 409);
  assert.equal(r2.body.error, 'rehash_mismatch');
  assert.equal(s2.signCalls().length, 0, 'tampered raw bytes entered the touch path');
});

test('happy path (shim): exactly one sign invocation; signature + provenance record come back asserted, display echoes digest and fingerprint', async () => {
  const s = fakeSigner();
  const built = validateHwkey('sign', { ...goodBundle(), display: { title: 'hello world' } }, {});
  const r = await runSign(built, baseOpts(s));
  assert.equal(r.http, 200, JSON.stringify(r.body));
  assert.equal(r.body.ok, true);
  assert.equal(r.body.honesty, 'asserted', 'a CLI that claims verified must be downgraded: the launcher never vouches (I2)');
  assert.equal(r.body.record.signature_hex, 'cd'.repeat(64));
  assert.equal(r.body.record.kind, 'sign');
  assert.equal(r.body.record.honesty, 'asserted');
  assert.equal(r.body.display.digest, DIGEST);
  assert.equal(r.body.display.pubkey_fingerprint, PINNED_FINGERPRINT);
  assert.equal(s.signCalls().length, 1);
  assert.ok(s.signCalls()[0].argv.includes('--digest'));
  assert.equal(s.signCalls()[0].argv[s.signCalls()[0].argv.indexOf('--digest') + 1], DIGEST);
});

test('no key material, no PIN, no display copy ever reaches the spawn argv (I1/I5 oracle bounding)', async () => {
  const s = fakeSigner();
  const built = validateHwkey('sign', { ...goodBundle(), display: { title: 'SECRET-TITLE-SENTINEL', venue: 'VENUE-SENTINEL' } }, {});
  const r = await runSign(built, { ...baseOpts(s), env: { ...baseOpts(s).env, ZEPHYR_HWKEY_PIN: 'PINSENTINEL999' } });
  assert.equal(r.http, 200);
  const argv = JSON.stringify(s.signCalls()[0].argv);
  for (const leak of ['SECRET-TITLE-SENTINEL', 'VENUE-SENTINEL', 'PINSENTINEL999', PAYLOAD.toString('base64')]) {
    assert.ok(!argv.includes(leak), 'argv leak: ' + leak);
  }
});

test('I3 one touch, one signature: a timeout is an honest terminal - exactly ONE invocation, zero retries', async () => {
  const s = fakeSigner({ hang: true });
  const built = validateHwkey('sign', goodBundle(), {});
  const r = await runSign(built, baseOpts(s));
  assert.equal(r.http, 504);
  assert.equal(r.body.error, 'hwkey_timeout');
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(s.signCalls().length, 1, 'the sign verb retried - one touch must mean one signature');
});

test('I3 a refused touch classifies honestly (never a wrong-PIN story) and is terminal', async () => {
  const s = fakeSigner({ failtouch: true });
  const r = await runSign(validateHwkey('sign', goodBundle(), {}), baseOpts(s));
  assert.equal(r.http, 409);
  assert.equal(r.body.error, 'touch');
  assert.equal(s.signCalls().length, 1);
});

test('fail closed on the wrong key: a device answering with a non-pinned key emits NOTHING (no record, no file)', async () => {
  const s = fakeSigner({ pubkeyHex: '22'.repeat(32) });
  const recordFile = path.join(s.dir, 'records.jsonl');
  const r = await runSign(validateHwkey('sign', goodBundle(), {}), { ...baseOpts(s), recordFile });
  assert.equal(r.http, 409);
  assert.equal(r.body.error, 'key_mismatch');
  assert.equal(fs.existsSync(recordFile), false);
});

test('a malformed CLI answer is cli_error, never a laundered success', async () => {
  const s = fakeSigner({ malformed: true });
  const r = await runSign(validateHwkey('sign', goodBundle(), {}), baseOpts(s));
  assert.equal(r.http, 502);
  assert.equal(r.body.error, 'cli_error');
});

test('PIN-always honored: no PIN in flight means the sign path refuses BEFORE the sidecar - zero invocations', async () => {
  const s = fakeSigner();
  const o = baseOpts(s); delete o.env.ZEPHYR_HWKEY_PIN;
  const r = await runSign(validateHwkey('sign', goodBundle(), {}), o);
  assert.equal(r.http, 400);
  assert.equal(r.body.error, 'no_pin');
  assert.equal(s.signCalls().length, 0);
});

test('unvalidated input never spawns: runSign refuses malformed built shapes at the door (I5)', async () => {
  const s = fakeSigner();
  for (const junk of [null, {}, { argv: [] }, { sign: true, argv: ['rm', '-rf'] }, { sign: true, argv: ['sign-9a', '--digest', 'nope'] }]) {
    const r = await runSign(junk, baseOpts(s));
    assert.equal(r.http, 400);
  }
  assert.equal(s.signCalls().length, 0);
});

test('amendment (a) verbatim on the sign path: child env is the allowlist ONLY - a server sentinel never rides, the PIN reaches the one child', async () => {
  const s = fakeSigner();
  const o = { ...baseOpts(s), env: { ...baseOpts(s).env, SERVER_ONLY_SENTINEL: 'LEAKME', https_proxy: 'http://evil' } };
  const r = await runSign(validateHwkey('sign', goodBundle(), {}), o);
  assert.equal(r.http, 200);
  const child = s.childEnv();
  for (const k of Object.keys(child)) assert.ok(CHILD_ENV_ALLOWLIST.includes(k), 'child env leaked ' + k);
  assert.equal(child.ZEPHYR_HWKEY_PIN, '123456');
  assert.ok(!('SERVER_ONLY_SENTINEL' in child) && !('https_proxy' in child));
  // structural rail: the sign sidecar source must never spread the server env
  const src = fs.readFileSync(path.join(HERE, '..', 'hwkey-sign.mjs'), 'utf8');
  assert.ok(!/\{\s*\.\.\.process\.env\s*\}/.test(src), 'a {...process.env} spread appeared in hwkey-sign.mjs');
});

test('amendment (b) verbatim on the sign path: timeout group-kills the whole tree - the grandchild orphan dies with the group', async () => {
  const s = fakeSigner({ hang: true });
  const r = await runSign(validateHwkey('sign', goodBundle(), {}), baseOpts(s));
  assert.equal(r.http, 504);
  const orphan = s.orphanPid();
  assert.ok(Number.isInteger(orphan) && orphan > 0, 'shim never registered an orphan');
  assert.ok(await pidDead(orphan), 'the timeout left an orphan alive outside the group kill');
});

// ------------------------------------------- FALSIFIER 2: parity by call-count + structural coverage
test('FALSIFIER 2 (loopback-vs-tailnet parity): one interface path, zero location-branching - proven by call-count and structural coverage, not by double invocation', async () => {
  // (a) structural: after comment-stripping, the sign layer carries ZERO location vocabulary and
  //     zero location-conditionals - the interface is location-blind BY CONSTRUCTION.
  const strip = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  for (const f of ['hwkey-sign-core.mjs', 'hwkey-sign.mjs']) {
    const code = strip(fs.readFileSync(path.join(HERE, '..', f), 'utf8'));
    assert.ok(!/\b(tailnet|tailscale|loopback|localhost|hostname|location|remote_host|peer_ip|origin_host)\b/i.test(code), f + ' carries location vocabulary in CODE');
    assert.ok(!/['"`]\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}['"`]/.test(code), f + ' carries an IP literal');
    assert.ok(!/\b(opts|options|env|body)\s*(\.\s*(host|location|transport|peer|origin)\b|\[\s*['"`](host|location|transport|peer|origin)['"`]\s*\])/.test(code), f + ' branches on a location-ish key');
  }
  // one call site reaches the single python spawn (runHwkey), exactly once:
  const sidecarCode = strip(fs.readFileSync(path.join(HERE, '..', 'hwkey-sign.mjs'), 'utf8'));
  assert.equal((sidecarCode.match(/\brunHwkey\s*\(/g) || []).length, 1, 'hwkey-sign.mjs must reach the ceremony through exactly one spawn-site call');
  assert.ok(!/spawn\(/.test(sidecarCode), 'hwkey-sign.mjs must not spawn directly - the sidecar remains the SOLE python-spawn site (I4)');
  // (b) call-count parity: two identical requests - the two senders (poster over Tailnet,
  //     publisher co-located on loopback) are INDISTINGUISHABLE to the interface - must yield
  //     byte-identical spawn invocations and exactly one invocation each, nothing extra.
  const s1 = fakeSigner(); const s2 = fakeSigner();
  const sharedKeys = path.join(s1.dir, 'shared-keys'); // identical keys-dir so argv is byte-comparable
  const r1 = await runSign(validateHwkey('sign', goodBundle(), {}), { ...baseOpts(s1), keysDir: sharedKeys });
  const r2 = await runSign(validateHwkey('sign', goodBundle(), {}), { ...baseOpts(s2), keysDir: sharedKeys });
  assert.equal(r1.http, 200); assert.equal(r2.http, 200);
  assert.equal(s1.signCalls().length, 1, 'hidden extra invocation - the parity count must be exactly one');
  assert.equal(s2.signCalls().length, 1);
  assert.deepEqual(s1.signCalls()[0].argv, s2.signCalls()[0].argv);
  assert.deepEqual(Object.keys(s1.childEnv()).sort(), Object.keys(s2.childEnv()).sort());
  assert.deepEqual({ ...r1.body.record, at: 0 }, { ...r2.body.record, at: 0 });
});

// ===================================================================== server-route rows

function bootLauncher(t, shim, extra = {}, withPin = true) {
  const s = serve(LAUNCHER, {
    OPS_DIR: tmp('signops-'),
    SEAMS_HWKEY_PYTHON: shim.python,
    SEAMS_HWKEY_ZEPHYR: shim.dir,
    ...(withPin ? { ZEPHYR_HWKEY_PIN: '123456' } : {}),
    SERVER_ONLY_SENTINEL: 'NEVER-TO-CHILD',
    ...extra,
  });
  t.after(() => killed(s.proc));
  return s;
}

test('server route: POST /api/hwkey/sign runs the ceremony through the single route and answers the asserted provenance record', async (t) => {
  const shim = fakeSigner();
  const s = bootLauncher(t, shim);
  const url = await s.url;
  const r = await jfetch(url + '/api/hwkey/sign', POSTJ({ ...goodBundle(), display: { title: 'hello world' } }));
  assert.equal(r.status, 200, r.raw);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.honesty, 'asserted');
  assert.equal(r.body.record.kind, 'sign');
  assert.equal(shim.signCalls().length, 1);
  const child = shim.childEnv();
  assert.ok(!('SERVER_ONLY_SENTINEL' in child), 'server env leaked through the sign route');
  assert.ok(!JSON.stringify(shim.signCalls()[0].argv).includes('hello world'), 'display copy rode the argv');
});

test('server route: a lying sender digest is 409 rehash_mismatch and the touch path is NEVER entered (route-level spy count == 0)', async (t) => {
  const shim = fakeSigner();
  const s = bootLauncher(t, shim);
  const url = await s.url;
  const r = await jfetch(url + '/api/hwkey/sign', POSTJ({ ...goodBundle(), declared_digest: 'ab'.repeat(32) }));
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'rehash_mismatch');
  assert.equal(shim.signCalls().length, 0, 'the route entered the touch path on mismatched bytes');
});

test('server route: a server with no adopted PIN refuses sign before the sidecar (PIN/TOUCH ALWAYS honored; zero invocations)', async (t) => {
  const shim = fakeSigner();
  const s = bootLauncher(t, shim, {}, false);
  const url = await s.url;
  const r = await jfetch(url + '/api/hwkey/sign', POSTJ(goodBundle()));
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'no_pin');
  assert.equal(shim.signCalls().length, 0);
});

test('provenance ledger: every accepted ceremony appends exactly one asserted record line under the ops dir (public ids and signature bases only; no payload bytes, no display copy)', async (t) => {
  const shim = fakeSigner();
  const opsDir = tmp('signops-');
  const s = serve(LAUNCHER, { OPS_DIR: opsDir, SEAMS_HWKEY_PYTHON: shim.python, SEAMS_HWKEY_ZEPHYR: shim.dir, ZEPHYR_HWKEY_PIN: '123456' });
  t.after(() => killed(s.proc));
  const url = await s.url;
  const r = await jfetch(url + '/api/hwkey/sign', POSTJ({ ...goodBundle(), display: { title: 'hello world' } }));
  assert.equal(r.status, 200, r.raw);
  const ledgerFile = path.join(opsDir, 'hwkey-sign-records.jsonl');
  const lines = fs.readFileSync(ledgerFile, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  const rec = JSON.parse(lines[0]);
  assert.equal(rec.kind, 'sign');
  assert.equal(rec.honesty, 'asserted');
  assert.equal(rec.digest, DIGEST);
  assert.equal(rec.pubkey_fingerprint, PINNED_FINGERPRINT);
  const raw = lines[0];
  assert.ok(!raw.includes(PAYLOAD.toString('base64')), 'payload bytes must never enter the ledger');
  assert.ok(!raw.includes('hello world'), 'display copy must never enter the ledger');
  assert.ok(!raw.includes('123456'), 'the PIN must never enter the ledger');
});
