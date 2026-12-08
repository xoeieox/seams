// Battery for the hardware-key ceremony core (spec reports/2026-11-09-launcher-hwkey/REPORT.md §5).
// Pure-function rows first; the mandatory panel-amendment rows (fixer brief 2026-11-09) drive the REAL
// spawn through a fake-python shim (server-side child_process is exactly what the amendments police:
// env allowlist, process-group cleanup, rc=20 consent rendering). The shim never imports zephyr.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  HWKEY_ACTIONS, PROVISION_ROUTES, REVOKE_REASONS, TOUCH_HINT,
  validateHwkey, classifyHwkeyError, statusModel, flowSteps, hwkeyResultView, createPinVault,
} from '../hwkey-core.mjs';
import { runHwkey, reapHwkeySidecars, CHILD_ENV_ALLOWLIST } from '../hwkey-sidecar.mjs';
import { sha256Hex } from '../hwkey-sign-core.mjs';
import { serve, killed, jfetch, POSTJ, LAUNCHER } from './helpers.mjs';

const OPTS = { allowProd: false, importDir: 'ops/hwkey-imports' };
const HEX64 = '11'.repeat(32);

test('actions are a closed set; unknown refuses before anything spawns', () => {
  assert.equal(validateHwkey('nuke', {}, OPTS).refusal.name, 'unknown_action');
  assert.equal(validateHwkey('', {}, OPTS).refusal.code, 400);
  assert.equal(validateHwkey('detect', {}, OPTS).argv.join(' '), 'detect');
  assert.equal(validateHwkey('status', {}, OPTS).prod, false);
  for (const a of HWKEY_ACTIONS) assert.ok(!validateHwkey(a, validBody(a), OPTS).refusal, a + ' must validate');
});

function validBody(a) {
  return {
    detect: {}, status: {}, mint: { serial: '28604731' },
    provision: { serial: '28604731', route: 'generate' },
    pair: { serial: '28604731', import_file: 'ceremony.pem', expect_pubkey_hex: HEX64 },
    register: { pubkey_hex: HEX64, agent_id: 'operator-hw', software_root_key_file: 'software-root.pem' },
    verify: { pubkey_hex: HEX64 },
    revoke: { pubkey_id: 'ed25519:' + 'A'.repeat(43), reason: 'rotated', software_root_key_file: 'software-root.pem' },
    sign: (() => {
      // the poster publish bundle (seams-launcher-sign-verb-v0): the digest is the launcher's own
      // rehash of the frozen payload - the closed set must answer for the pinned-ceremony shape.
      const payload = Buffer.from('{"content_id":"post:hello-world-0001"}', 'utf8');
      return {
        payload_b64: payload.toString('base64'),
        content_id: 'post:hello-world-0001',
        declared_digest: sha256Hex(new Uint8Array(payload)),
        pubkey_hex: 'b642d75153c18f51131c7142801eb4702e1ec977e9ce3ab40b29986c62f84d12', // the pinned ceremony key
        pinned_fingerprint: '0d40a055beabfbbcdb427a2c82cb34a2',
      };
    })(),
  }[a];
}

test('serials, hexes, ids are closed shapes; near-misses refuse', () => {
  assert.equal(validateHwkey('provision', { serial: 'abc', route: 'generate' }, OPTS).refusal.name, 'bad_serial');
  assert.equal(validateHwkey('provision', { serial: '28604731x', route: 'generate' }, OPTS).refusal.name, 'bad_serial');
  assert.equal(validateHwkey('provision', { serial: '28604731', route: 'copy' }, OPTS).refusal.name, 'bad_route');
  assert.equal(validateHwkey('provision', { serial: '28604731', route: 'generate', import_file: 'a.pem' }, OPTS).refusal.name, 'bad_json');
  assert.equal(validateHwkey('pair', { serial: '28604731', import_file: 'a.pem', expect_pubkey_hex: 'ab'.repeat(32).toUpperCase() }, OPTS).refusal.name, 'bad_hex');
  assert.equal(validateHwkey('pair', { serial: '28604731', import_file: 'a.pem', expect_pubkey_hex: HEX64 }, OPTS).refusal, undefined); // lowercase all-digit hex is VALID
  assert.equal(validateHwkey('register', { pubkey_hex: HEX64, agent_id: 'x'.repeat(65), software_root_key_file: 'r.pem' }, OPTS).refusal.name, 'bad_agent_id');
  assert.equal(validateHwkey('revoke', { pubkey_id: 'ed25519:' + 'A'.repeat(43), reason: 'oops', software_root_key_file: 'r.pem' }, OPTS).refusal.name, 'bad_reason');
});

test('import FILES are containment-bound basenames; traversal is dead on arrival', () => {
  for (const evil of ['../../etc/passwd.pem', '/abs/ceremony.pem', 'sub/dir/c.pem', 'no-extension', 'a.sh', '.hidden.pem', 'x'.repeat(70) + '.pem']) {
    assert.equal(validateHwkey('pair', { serial: '28604731', import_file: evil, expect_pubkey_hex: HEX64 }, OPTS).refusal.name, 'bad_file', evil);
  }
  const ok = validateHwkey('pair', { serial: '28604731', import_file: 'ceremony-9a.pem', expect_pubkey_hex: HEX64 }, OPTS);
  const idx = ok.argv.indexOf('--import-file');
  assert.equal(ok.argv[idx + 1], 'ops/hwkey-imports/ceremony-9a.pem'); // containment by construction
});

test('prod is DOUBLE-gated at the launcher edge; one gate alone never writes', () => {
  const body = { ...validBody('register'), i_understand_this_is_prod: true };
  assert.equal(validateHwkey('register', body, { ...OPTS, allowProd: false }).refusal.name, 'prod_guard');
  const both = validateHwkey('register', body, { ...OPTS, allowProd: true });
  assert.equal(both.refusal, undefined);
  assert.equal(both.prod, true);
  assert.equal(validateHwkey('register', validBody('register'), { ...OPTS, allowProd: true }).prod, false); // env alone => staging
});

test('pair carries the byte-identity expectation; verify carries the device flag', () => {
  const p = validateHwkey('pair', validBody('pair'), OPTS);
  assert.ok(p.argv.includes('--pair') && p.argv.includes('--expect-pubkey-hex') && p.argv.includes('--route') && p.argv[p.argv.indexOf('--route') + 1] === 'import');
  assert.equal(validateHwkey('verify', { pubkey_hex: HEX64, check_device: true }, OPTS).argv.includes('--check-device'), true);
  assert.equal(validateHwkey('verify', { pubkey_hex: HEX64 }, OPTS).argv.includes('--check-device'), false);
  assert.equal(validateHwkey('verify', { pubkey_hex: HEX64, sneaky: 1 }, OPTS).refusal.name, 'bad_json');
});

test('the touch truth OUTRANKS everything, including the PKCS#11 wording that lies', () => {
  const t = classifyHwkeyError('PKCS#11 C_Sign failed: rv=0x101 (CKR_USER_NOT_LOGGED_IN) — touch the metal');
  assert.equal(t.name, 'touch');
  assert.equal(t.plain, TOUCH_HINT);
  // ordering evidence: same text carries "logged in" (would mislead) AND the touch marker -> touch wins
  const t2 = classifyHwkeyError('User login failed (CKR_USER_NOT_LOGGED_IN)');
  assert.equal(t2.name, 'touch', '0x101-family text must render as touch, never as a wrong-PIN story');
  assert.equal(classifyHwkeyError('no PIN available: set ZEPHYR_HWKEY_PIN or type at prompt').name, 'no_pin');
  // 2026-11-10 cold-key staging: a refused PIN must NEVER borrow the touch banner (3-strike
  // truth); the honest verdicts classify to their own named classes, rendered inconclusive.
  assert.equal(classifyHwkeyError('PKCS#11 call failed: rv=0x000000A0 (C_Login — check the PIN; a missing TOUCH surfaces here as rv 0x101 on some applets)').name, 'pin_failed');
  assert.equal(classifyHwkeyError('GENERATED, UNPROVEN: the key verb succeeded but the fresh-process read back nothing').name, 'generated_unproven');
  assert.equal(classifyHwkeyError('the module refuses CKA_VALUE and CKA_EC_POINT on the public-key object — the view is attrs-blind; FAIL CLOSED').name, 'attrs_blind');
  assert.equal(hwkeyResultView({ error: 'generated_unproven', plain: 'x' }).kind, 'inconclusive');
  assert.equal(hwkeyResultView({ ok: true, trusted: false, detail: 'no root anchor is configured' }).kind, 'inconclusive');
  assert.equal(hwkeyResultView({ ok: true, trusted: true }).kind, 'ok');
  assert.equal(classifyHwkeyError('slot 9a ALREADY HOLDS A KEY — refusing to overwrite').name, 'populated');
  assert.equal(classifyHwkeyError('BYTE-IDENTITY PROOF FAILED: device is not the expected key').name, 'identity');
  assert.equal(classifyHwkeyError('FAIL CLOSED: expected pubkey mismatch').name, 'fail_closed');
  assert.equal(classifyHwkeyError('slot 9a is empty — provision it first').name, 'empty_slot');
  assert.equal(classifyHwkeyError('refusing PROD keys dir; pass --i-understand-this-is-prod').name, 'prod_guard');
  assert.equal(classifyHwkeyError('no token present; insert the YubiKey').name, 'no_key');
  assert.equal(classifyHwkeyError('cannot load PKCS#11 module: libykcs11.dylib not found').name, 'no_module');
  assert.equal(classifyHwkeyError('Traceback: ValueError whatever').name, 'cli_error');
  assert.equal(classifyHwkeyError('x'.repeat(900)).verbatim.length, 400); // verbatim rides, bounded
});

test('status model tags provenance honestly', () => {
  const m = statusModel({
    anchors: [
      { pubkey_id: 'ed25519:R1', registered: true, status: 'active', role: 'human', assurance_tier: 'software' },
      { pubkey_id: 'ed25519:R2', registered: true, status: 'revoked', role: 'human', assurance_tier: 'hardware' },
    ],
    proofs: [{ serial: '28604731', route: 'generate', pubkey_id: 'ed25519:P', pubkey_hex: HEX64, registry_status: 'active', paired_with: [] }],
    trust_model: 'any-of-N (union of pinned roots), NOT M-of-N',
    detect: { keys: [{ serial: '28604731', slot_9a: 'populated' }], error: null },
  });
  assert.equal(m.anchors[0].tag, 'verified');
  assert.equal(m.anchors[1].tag, 'asserted');
  assert.match(m.anchors[1].note, /NO trust \(G1\)/);
  assert.equal(m.proofs[0].tag, 'verified');
  assert.equal(m.devices[0].tag, 'verified');
  assert.equal(m.trustModel, 'any-of-N (union of pinned roots), NOT M-of-N');
  assert.equal(statusModel({ error: 'no pkcs11 module' }).error, 'no pkcs11 module');
});

test('flow gates: steps unlock in order; mint gates the proof; verify stays re-runnable; revoke always available', () => {
  const empty = flowSteps({ anchors: [], proofs: [], devices: [] }, {});
  assert.equal(empty[0].done, false);
  assert.equal(empty[1].done, false);
  const detected = flowSteps({ anchors: [], proofs: [], devices: [{ serial: '1', slot_9a: 'empty' }] }, {});
  assert.equal(detected[0].done, true);
  assert.equal(detected[1].done, false);
  // 2026-11-10 cold-key truth: key-no-cert means the KEY IS THERE (amber, not red):
  // provision is done-equivalent, mint is the honest next gate. Re-provision would be refused.
  const noCert = flowSteps({ anchors: [], proofs: [], devices: [{ serial: '1', slot_9a: 'key-no-cert' }] }, {});
  assert.equal(noCert[1].done, true);
  assert.equal(noCert[2].done, false);
  const prov = flowSteps({ anchors: [], proofs: [], devices: [{ serial: '1', slot_9a: 'populated' }] }, {});
  assert.equal(prov[1].done, true);
  assert.equal(prov[2].done, false); // populated but unproven: the mint gate is open
  const minted = flowSteps({ anchors: [], proofs: [{ registry_status: 'unregistered', paired_with: [] }], devices: [{ slot_9a: 'populated' }] }, {});
  assert.equal(minted[2].done, true);
  const reged = flowSteps({ anchors: [{ status: 'active' }], proofs: [{ registry_status: 'active', paired_with: ['2'] }], devices: [{ slot_9a: 'populated' }] }, {});
  assert.equal(reged[3].done, true);  assert.equal(reged[4].done, true);
  assert.equal(reged[5].done, false); // one active root is not dual
  const dual = flowSteps({ anchors: [{ status: 'active' }, { status: 'active' }], proofs: [{ registry_status: 'active', paired_with: [] }], devices: [{ slot_9a: 'populated' }] }, {});
  assert.equal(dual[5].done, true);
  assert.equal(dual[6].always, true); // revoke is never a gated step you can lose access to
});

// ---------- MANDATORY PANEL AMENDMENTS (fixer brief seams-launcher-hwkey-ui-v0, 2026-11-09) ----------
// Red rows for red lines 1-3 of the brief; they drive hwkey-sidecar.mjs through a fake-python shim.
// The shim dispatches on the CLI verb the sidecar injects (argv contains 'detect' / 'status' /
// 'provision-9a') and reports through files under its cwd (the fake zephyr dir the test controls).
// The shim is named 'fakepy' on purpose: the server-exit pkill sweep must match ONLY the real
// `python -m zephyr.hwkey` argv shape - never an in-flight battery child (cross-suite safety).
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CONSENT_COPY =
  'CONSENT REQUIRED: this ceremony write is irreversible. The hardware anchor is about to join the ' +
  'registry under the software root signature. Nothing has been written yet - read this, then re-run ' +
  'with the agreement the tool names, or walk away.';

function fakePython(extraModes = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seams-hwkey-shim-'));
  fs.mkdirSync(path.join(dir, 'zephyr'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'zephyr', 'hwkey.py'), '# fake zephyr marker - the launcher battery never imports zephyr\n');
  const py = path.join(dir, 'fakepy');
  fs.writeFileSync(py, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    "const { spawn } = require('node:child_process');",
    'const argv = process.argv.slice(2).join(\' \');',
    'const OUT = process.cwd();',
    'if (argv.includes(\'detect\')) {',
    '  fs.writeFileSync(OUT + \'/envdump.json\', JSON.stringify(process.env));',
    '  process.stdout.write(\'{}\');',
    '  process.exit(0);',
    '}',
    'if (argv.includes(\'status\')) {',
    `  process.stderr.write(${JSON.stringify(CONSENT_COPY)});`,
    '  process.exit(20);',
    '}',
    'if (argv.includes(\'provision-9a\')) {',
    '  fs.writeFileSync(OUT + \'/shimpid\', String(process.pid));',
    '  const gc = spawn(process.execPath, [\'-e\', \'setTimeout(()=>{},120000)\'], { stdio: \'ignore\' });',
    '  fs.writeFileSync(OUT + \'/gcpid\', String(gc.pid));',
    '  setTimeout(() => {}, 120000);',
    '}',
  ].join('\n'));
  fs.chmodSync(py, 0o755);
  for (const [name, body] of Object.entries(extraModes)) {
    const p = path.join(dir, name);
    fs.writeFileSync(p, '#!/usr/bin/env node\n' + body);
    fs.chmodSync(p, 0o755);
  }
  return { dir, python: py };
}
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function waitDead(pid, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (!pidAlive(pid)) return true; await sleep(50); }
  return !pidAlive(pid);
}
function readPid(file) { return Number(fs.readFileSync(file, 'utf8')); }
async function waitFile(file, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (fs.existsSync(file)) return true; await sleep(50); }
  return false;
}

test('env allowlist: sidecar spawn carries ONLY PATH/HOME/ZEPHYR_HWKEY_PIN/ZEPHYR_PKCS11_MODULE - a sentinel in the server env NEVER reaches the child', async () => {
  const { dir, python } = fakePython();
  process.env.ZEPHYR_HWKEY_PIN = '4711';
  process.env.ZEPHYR_PKCS11_MODULE = '/lib/fake-ykcs11.so';
  process.env.AWS_SECRET = 'AKIA-SENTINEL-must-never-reach-child';
  process.env.SEAMS_HWKEY_ALLOW_PROD = '1-sentinel';
  try {
    const r = await runHwkey('detect', validateHwkey('detect', {}, OPTS), { python, zephyrDir: dir, keysDir: path.join(dir, 'keys') });
    assert.equal(r.http, 200, 'shim detect must exit 0: ' + JSON.stringify(r.body));
    assert.ok(await waitFile(path.join(dir, 'envdump.json'), 3000), 'shim never recorded the child env');
    const dump = JSON.parse(fs.readFileSync(path.join(dir, 'envdump.json'), 'utf8'));
    assert.ok(!('AWS_SECRET' in dump), 'AWS_SECRET reached the sidecar child - the env is not an allowlist');
    assert.ok(!('SEAMS_HWKEY_ALLOW_PROD' in dump), 'a server-side gate sentinel reached the child');
    // macOS (dyld) injects __CF_USER_TEXT_ENCODING into every child regardless of the passed env -
    // uid-keyed, secret-free. Tolerated ONLY on darwin; every other platform stays strict.
    const PLATFORM_INJECTED = process.platform === 'darwin' ? ['__CF_USER_TEXT_ENCODING'] : [];
    for (const k of Object.keys(dump)) assert.ok(CHILD_ENV_ALLOWLIST.includes(k) || PLATFORM_INJECTED.includes(k), 'foreign env key reached the child: ' + k);
    assert.equal(dump.ZEPHYR_HWKEY_PIN, '4711', 'the PIN must reach the ceremony child via env (never argv)');
    assert.equal(dump.ZEPHYR_PKCS11_MODULE, '/lib/fake-ykcs11.so');
    assert.deepEqual(CHILD_ENV_ALLOWLIST.slice().sort(), ['HOME', 'PATH', 'ZEPHYR_HWKEY_PIN', 'ZEPHYR_PKCS11_MODULE', 'ZEPHYR_HUMAN_ROOT_ANCHOR', 'ZEPHYR_HUMAN_ROOT_ANCHORS'].sort());
    // structural rail: the spawn site itself must never spread process.env
    const src = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'hwkey-sidecar.mjs'), 'utf8');
    assert.ok(!src.includes('...process.env'), 'sidecar source spreads process.env');
  } finally {
    for (const k of ['ZEPHYR_HWKEY_PIN', 'ZEPHYR_PKCS11_MODULE', 'AWS_SECRET', 'SEAMS_HWKEY_ALLOW_PROD']) delete process.env[k];
  }
});

test('no strays: a sidecar timeout kills the PROCESS GROUP - kill(-pid), poll until gone, the orphaned grandchild is observed dead', async () => {
  const { dir, python } = fakePython();
  const built = validateHwkey('provision', { serial: '28604731', route: 'generate' }, OPTS);
  try {
    const r = await runHwkey('provision', built, { python, zephyrDir: dir, keysDir: path.join(dir, 'keys'), timeoutMs: 1500 });
    assert.equal(r.http, 504);
    assert.match(r.body.plain, /a vendor operation may still be in flight/i, 'timeout refusal must carry the honest in-flight wording (spec amendment b)');
    assert.equal(await waitFile(path.join(dir, 'gcpid'), 3000), true, 'shim never recorded its grandchild');
    const gcPid = readPid(path.join(dir, 'gcpid'));
    const shimPid = readPid(path.join(dir, 'shimpid'));
    assert.ok(await waitDead(gcPid, 5000), `stray survivor: grandchild pid ${gcPid} outlived the timeout - cleanup is not a process-group kill`);
    assert.ok(!pidAlive(shimPid), `stray survivor: shim pid ${shimPid} outlived the timeout`);
  } finally {
    for (const f of ['gcpid', 'shimpid']) {
      try { if (fs.existsSync(path.join(dir, f))) process.kill(readPid(path.join(dir, f)), 'SIGKILL'); } catch { /* already dead */ }
    }
  }
});

test('server-exit sweep: SIGTERM on the launcher server reaps EVERY ceremony child - registry kill plus the pkill sweep', async () => {
  // decoy: an out-of-registry stray of the real CLI shape (argv0 'python3 -m zephyr.hwkey ...', named
  // like python on purpose) - only the pkill sweep can reach it; the fakepy battery child must NEVER
  // match the sweep pattern, or concurrent suites would strangle each other's spawns.
  const { dir, python } = fakePython({
    python3: "require('node:fs').writeFileSync(require('node:path').join(process.cwd(), 'decoypid'), String(process.pid)); setTimeout(() => {}, 120000);",
  });
  const decoy = spawn(path.join(dir, 'python3'), ['-m', 'zephyr.hwkey', 'provision-9a'], { cwd: dir, stdio: 'ignore' });
  let s = null;
  try {
    s = serve(LAUNCHER, {
      PORT: '0', OPS_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'seams-hwkey-ops-')),
      NODE_ONE_URL: 'http://127.0.0.1:1', SEAMS_HWKEY_PYTHON: python, SEAMS_HWKEY_ZEPHYR: dir, SEAMS_HWKEY_KEYS_DIR: path.join(dir, 'keys'),
    });
    const url = await s.url;
    const inflight = jfetch(url + '/api/hwkey/provision', POSTJ({ serial: '28604731', route: 'generate' })).catch(() => null);
    assert.equal(await waitFile(path.join(dir, 'gcpid'), 5000), true, 'the in-flight ceremony child never registered its pids');
    const shimPid = readPid(path.join(dir, 'shimpid'));
    const gcPid = readPid(path.join(dir, 'gcpid'));
    s.proc.kill('SIGTERM');
    await killed(s.proc);
    await inflight;
    assert.ok(await waitDead(decoy.pid, 5000), 'pkill sweep left the out-of-registry stray alive on server exit');
    assert.ok(await waitDead(shimPid, 5000), 'the registry sweep left the ceremony child alive on server exit');
    assert.ok(await waitDead(gcPid, 5000), 'orphaned grandchild survived the server exit - not a process-group reap');
  } finally {
    try { decoy.kill('SIGKILL'); } catch { /* gone */ }
    if (s && s.proc.exitCode === null) { try { s.proc.kill('SIGKILL'); } catch { /* gone */ } }
  }
});

test('consent copy render: rc=20 surfaces the consent copy VERBATIM through the UI render path - never a system-error banner', async () => {
  const { dir, python } = fakePython();
  const r = await runHwkey('status', validateHwkey('status', {}, OPTS), { python, zephyrDir: dir, keysDir: path.join(dir, 'keys') });
  assert.equal(r.http, 403);
  assert.equal(r.body.error, 'consent_required', 'rc=20 must classify as consent, not the generic CLI-error banner');
  assert.equal(r.body.consent_copy, CONSENT_COPY, 'the consent copy rides VERBATIM from the CLI - no paraphrase, no truncation');
  const view = hwkeyResultView(r.body);
  assert.equal(view.kind, 'consent', 'rc=20 must render through the consent path, never the system-error banner');
  assert.equal(view.copy, CONSENT_COPY, 'the UI consent panel shows the copy verbatim');
  assert.notEqual(view.kind, 'error');
  // the error banner path stays intact for everything else, and rc=20 never touches the classifier
  assert.equal(hwkeyResultView({ error: 'cli_error', plain: 'x', verbatim: 'y' }).kind, 'error');
  assert.equal(hwkeyResultView({}).kind, 'ok');
  assert.notEqual(classifyHwkeyError(CONSENT_COPY).name, 'consent_required', 'consent is an EXIT-CODE class, not a string-match of the classifier');
});

// ---------- GAP A (MAC FORGE 2026-11-10): PIN lifecycle - spec amendment (a) clause ----------
// Proves the lifecycle end to end on the real spawn: boot adoption out of the server environment,
// in-flight retention through the step token, post-step clearing (server-side slot and env),
// ceremony re-arm from the vault, and the server wiring rails (structural, house style).
test('PIN lifecycle: server clears the PIN when a step ends - retained only in-flight (amendment a)', async () => {
  const { dir, python } = fakePython();
  const PIN = '4711';
  process.env.ZEPHYR_HWKEY_PIN = PIN;
  process.env.AWS_SECRET = 'AKIA-SENTINEL-gapA-never-child';
  const vault = createPinVault();
  try {
    assert.equal(vault.adoptedFromEnv(), true, 'a PIN present at boot is adopted');
    assert.ok(!('ZEPHYR_HWKEY_PIN' in process.env), 'the PIN must NOT ride the server environment after adoption');
    assert.deepEqual(vault.state(), { adopted: true, inFlight: false }, 'between steps nothing is in flight');
    assert.ok(!JSON.stringify(vault).includes(PIN), 'the vault never serializes the PIN');
    const tok = vault.beginStep();
    const tokPin = tok && tok.ZEPHYR_HWKEY_PIN;
    assert.equal(tokPin, PIN, 'the step token carries the PIN (single read: the token is read-once)');
    assert.equal(vault.state().inFlight, true, 'the PIN is retained in-flight only');
    const r = await runHwkey('detect', validateHwkey('detect', {}, OPTS), {
      python, zephyrDir: dir, keysDir: path.join(dir, 'keys'),
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ZEPHYR_HWKEY_PIN: tokPin },
    });
    assert.equal(r.http, 200, 'shim detect must exit 0: ' + JSON.stringify(r.body));
    assert.ok(await waitFile(path.join(dir, 'envdump.json'), 3000), 'shim never recorded the child env');
    const dump = JSON.parse(fs.readFileSync(path.join(dir, 'envdump.json'), 'utf8'));
    assert.equal(dump.ZEPHYR_HWKEY_PIN, PIN, 'in-flight retention: the child sees the PIN during the step');
    assert.ok(!('AWS_SECRET' in dump), 'the server env is not the spawn source - the in-flight token is');
    vault.endStep();
    assert.equal(vault.state().inFlight, false, 'the step end clears the server-side in-flight copy');
    assert.ok(!('ZEPHYR_HWKEY_PIN' in process.env), 'post-step: no PIN in the server environment');
    process.env.ZEPHYR_HWKEY_PIN = 'LATE-EXPORT-must-be-swept';
    const tok2 = vault.beginStep();
    assert.equal(tok2.ZEPHYR_HWKEY_PIN, PIN, 'the vault re-arms later steps from its held secret - no env re-export needed');
    vault.endStep();
    assert.ok(!('ZEPHYR_HWKEY_PIN' in process.env), 'clear-on-step-end is unconditional: a late env copy is swept at step end');
    const srv = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'server.mjs'), 'utf8');
    assert.match(srv, /const hwkeyPin = createPinVault\(\);/, 'the server owns exactly one vault');
    assert.match(srv, /hwkeyPin\.adoptedFromEnv\(\);/, 'the server adopts the PIN out of its environment at boot');
    assert.match(srv, /finally\s*\{\s*hwkeyPin\.endStep\(\);/, 'every step clears the PIN in a finally');
    assert.ok(!/runHwkey\([\s\S]{0,500}\.\.\.process\.env/.test(srv), 'the step spawn env never spreads process.env');
  } finally {
    delete process.env.ZEPHYR_HWKEY_PIN;
    delete process.env.AWS_SECRET;
    vault.endStep();
  }
});

// ---------- ROUND 2 (MAC FORGE red-team remediation 2026-11-10): R2 + R3 ----------
// The two amendment-(a) holes the red-team council proved: (1) a step WITHOUT an in-flight PIN
// hands the sidecar `undefined`, so the allowlist fallback reads the SERVER's process.env - any
// server-only variable rides into a ceremony child; (2) verbatim CLI stderr rides to the window
// unredacted - a CLI echoing the PIN into its error output puts the PIN in a response body.
test('the PIN never rides a response, and ceremony children get a server-built env (R2+R3)', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seams-r2r3-'));
  const zdir = path.join(baseDir, 'zephyr-root');
  fs.mkdirSync(path.join(zdir, 'zephyr'), { recursive: true });
  fs.writeFileSync(path.join(zdir, 'zephyr', 'hwkey.py'), '# fake vendor package\n');
  const shim = path.join(baseDir, 'fakepy-leak.mjs');
  fs.writeFileSync(shim, '#!/usr/bin/env node\nprocess.stderr.write("auth failed; the env PIN was [" + (process.env.ZEPHYR_HWKEY_PIN || "none") + "]");\nprocess.exit(1);\n');
  fs.chmodSync(shim, 0o755);
  const PIN2 = 'canary-7731-do-not-leak';
  const LOG = path.join(baseDir, 'spawns.jsonl'); fs.writeFileSync(LOG, '');
  const REC = path.join(baseDir, 'recorder.cjs');
  fs.writeFileSync(REC, [
    "const cp = require('node:child_process');",
    "const fsx = require('node:fs');",
    "const LOGP = process.env.SEAMS_Y3_LOG;",
    "const KEYS = (process.env.SEAMS_Y3_ENVKEYS || '').split(',').filter(Boolean);",
    "const oSp = cp.spawn, oSpS = cp.spawnSync;",
    "const pickEnv = (opts) => { if (!opts || !opts.env) return undefined; const o = {}; for (const k of KEYS) if (typeof opts.env[k] === 'string') o[k] = opts.env[k]; return Object.keys(o).length ? o : undefined; };",
    "const rec = (kind, cmd, args, opts) => { try { fsx.appendFileSync(LOGP, JSON.stringify({ kind, pid: process.pid, cmd: String(cmd), args: (args || []).map(String), env: pickEnv(opts) }) + '\\n'); } catch { } };",
    "cp.spawn = function (cmd, args, opts) { rec('spawn', cmd, args, opts); return oSp.apply(cp, arguments); };",
    "cp.spawnSync = function (cmd, args, opts) { rec('spawnSync', cmd, args, opts); return oSpS.apply(cp, arguments); };",
  ].join('\n'));
  const mkEnv = (tag, extra) => {
    const opsDir = path.join(baseDir, 'ops-' + tag); fs.mkdirSync(opsDir, { recursive: true });
    fs.mkdirSync(path.join(baseDir, 'keys'), { recursive: true });
    return {
      PORT: '0', OPS_DIR: opsDir, NODE_ONE_PORT: '0',
      SEAMS_HWKEY_PYTHON: shim, SEAMS_HWKEY_ZEPHYR: zdir, SEAMS_HWKEY_KEYS_DIR: path.join(baseDir, 'keys'),
      SEAMS_Y3_LOG: LOG, SEAMS_Y3_ENVKEYS: 'SEAMS_R2_MARKER,ZEPHYR_HWKEY_PIN',
      NODE_OPTIONS: (process.env.NODE_OPTIONS ? process.env.NODE_OPTIONS + ' ' : '') + '--require ' + REC,
      SEAMS_R2_MARKER: 'mk-9f2c-server-side-only',
      ...extra,
    };
  };
  const shimEvents = () => fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).filter((e) => String(e.cmd).includes('fakepy-leak'));
  // (A) NO PIN at boot: the step env must STILL be server-built - a server-only marker never rides
  const sA = serve(LAUNCHER, mkEnv('a', {}));
  try {
    const base = await sA.url;
    await jfetch(base + '/api/hwkey/detect', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => {});
    const evs = shimEvents();
    assert.ok(evs.length >= 1, 'the detect step spawned the shim at all');
    for (const e of evs) assert.ok(!(e.env && 'SEAMS_R2_MARKER' in e.env), 'R3: the ceremony child env is server-BUILT, never inherited: a server-only marker rode into the child');
  } finally { await killed(sA.proc); }
  // (B) PIN adopted: explicit env carries the PIN; the CLI that ECHOES the PIN in stderr can
  // never surface it in the response body (the vault redacts at the response boundary).
  const sB = serve(LAUNCHER, mkEnv('b', { ZEPHYR_HWKEY_PIN: PIN2 }));
  try {
    const base = await sB.url;
    const r0 = await jfetch(base + '/api/hwkey/detect', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.ok(!String(r0.raw).includes(PIN2), 'R2: the PIN never appears in the response body: ' + String(r0.raw).slice(0, 300));
    assert.match(String(r0.raw), /redacted-hwkey-pin/, 'the echoed PIN was cut at the response boundary, visibly');
    const evs = shimEvents();
    const last = evs[evs.length - 1];
    assert.ok(last && last.env && last.env.ZEPHYR_HWKEY_PIN === PIN2, 'R3: the ceremony child gets the PIN through an explicit server-built env');
    assert.ok(!(last.env && 'SEAMS_R2_MARKER' in last.env), 'R3: the marker stays server-side even on a PIN step');
  } finally { await killed(sB.proc); }
});

test('PIN vault hardening (R3): read-once tokens, refcounted in-flight steps, idle sweep, deep redaction', async () => {
  const PIN3 = 'unit-pin-vvvvvvvv';
  process.env.ZEPHYR_HWKEY_PIN = PIN3;
  const vault = createPinVault();
  try {
    assert.equal(vault.adoptedFromEnv(), true);
    assert.ok(!('ZEPHYR_HWKEY_PIN' in process.env), 'adoption clears the environment');
    const t1 = vault.beginStep();
    const t2 = vault.beginStep(); // concurrent step: refcounted, both in flight
    assert.equal(t1 && t1.ZEPHYR_HWKEY_PIN, PIN3, 'first read hands the value to the spawn site');
    assert.equal(t1.ZEPHYR_HWKEY_PIN, undefined, 'read-once: a token never hands the value twice');
    vault.endStep(); // closes the OLDEST open step only
    assert.equal(vault.state().inFlight, true, 'refcounted: a second live step keeps the slot in-flight');
    assert.equal(t2 && t2.ZEPHYR_HWKEY_PIN, PIN3, 'the concurrent step still gets its one read');
    vault.endStep();
    assert.equal(vault.state().inFlight, false, 'the last step end clears in-flight');
    const t3 = vault.beginStep({ ttlMs: 30 }); // a step that never ends
    assert.equal(t3 && t3.ZEPHYR_HWKEY_PIN, PIN3);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(vault.state().inFlight, false, 'the idle sweeper closes a forgotten step');
    assert.equal(t3.ZEPHYR_HWKEY_PIN, undefined, 'a swept token is dead');
    process.env.ZEPHYR_HWKEY_PIN = PIN3; // late stray copy on the server env
    vault.endStep();
    assert.ok(!('ZEPHYR_HWKEY_PIN' in process.env), 'stray env copy swept at step end');
    const payload = { plain: 'cli said ' + PIN3 + ' back', list: ['x', { deep: PIN3 }], n: 7, nested: { deep: 'tail ' + PIN3 + ' tail', keep: 'clean' } };
    const cutBody = vault.redact(payload);
    assert.ok(!JSON.stringify(cutBody).includes(PIN3), 'R2: redaction is DEEP - nested strings everywhere are cut');
    assert.ok(JSON.stringify(payload).includes(PIN3), 'redact clones; it never mutates the original');
    assert.match(JSON.stringify(cutBody), /redacted-hwkey-pin/);
    assert.ok(!JSON.stringify(vault).includes(PIN3), 'introspection never carries the value, redaction or not');
  } finally {
    delete process.env.ZEPHYR_HWKEY_PIN;
    vault.endStep();
  }
});
