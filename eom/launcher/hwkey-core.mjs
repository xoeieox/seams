// Seams launcher — hardware-key setup flow, pure core. ZERO deps, browser-safe (no node imports):
// this file is imported by public/app.js AND by the node --test battery AND by server.mjs. The
// spawn lives in hwkey-sidecar.mjs; nothing here touches disk, net, or child processes.
//
// What this is: the request/validation/refusal-classifier layer for the YubiKey PIV slot-9a
// ceremony (Erah ruling D6, 2026-11-09; spec reports/2026-11-09-launcher-hwkey/REPORT.md section 5).
// The ceremony itself is zephyr.hwkey (a python CLI); this window is the driver and the honest
// mirror. The same structural honesty rule as everywhere else in the launcher: every claim row
// carries 'verified' (a machinery check ran THIS session — here: fresh zephyr.hwkey output read by
// this launcher's own child process) or 'asserted' (the CLI's own claims dict, the device's word,
// the registry's word — never re-derived here).
//
// Closed sets everywhere, no defaults on safety-bearing fields:
//   - action is one of the seven flow steps, unknown refuses before spawn;
//   - the PIN NEVER enters this layer at all (server env -> CLI env only; argv leaks to ps);
//   - import/root-key FILES are basenames under the custody dir — path traversal dead on arrival;
//   - the PROD keys dir is refused UNLESS both gates hold (body.i_understand_this_is_prod === true
//     AND server env SEAMS_HWKEY_ALLOW_PROD=1) — the keymint.py:52 _prod_guard_blocks precedent,
//     enforced at the launcher edge before anything spawns. Dry-run is the default and the norm.
// 2026-12-07 (seams-launcher-sign-verb-v0): the poster-ceremony sign verb is a SEPARATE pure
// module so the window/server/tests share ONE fingerprint+rehash implementation; hwkey-core only
// routes it through the same closed-set edge. Circular-safe: hwkey-sign-core imports NOTHING.
import { validateSignBundle } from './hwkey-sign-core.mjs';

export const HWKEY_ACTIONS = ['detect', 'provision', 'mint', 'pair', 'register', 'verify', 'status', 'revoke', 'sign'];
// 'sign' = the poster PUBLISH ceremony (2026-12-07, spec seams-launcher-sign-verb-v0, bound after
// gate 7354ae9a): rehash the received canonical payload LOCALLY (never trust the sender hash),
// display digest + locally-derived fingerprint, ONE touch, one Ed25519 signature, asserted-only
// provenance record. Validation/rehash/fingerprint live in hwkey-sign-core.mjs (pure, shared
// with the window); the ceremony half is hwkey-sign.mjs (sidecar-local raw-buffer rehash gate,
// single spawn-site call, no retry, fail-closed on the wrong key). DISTINCT from the sibling
// 'sign-version' custody-ledger verb (hwkey-sign-version-verb-v0): different ceremony, different
// record schema, neither subsumes the other.
// 'mint' = mint-proof-9a (2026-11-10 cold-key staging): the honest recovery verb for
// GENERATED-UNPROVEN / key-no-cert / attrs-blind — fresh-process card read, certificate
// materialization only, NEVER a key write. readback-9a stays INTERNAL to the CLI (hidden
// subparser, prod-guard-exempt): never exposed through this edge.
export const PROVISION_ROUTES = ['generate', 'import'];
export const REVOKE_REASONS = ['rotated', 'retired', 'compromised'];

// Spike ground truth (mem spike/y1-piv-ed25519-signing-roundtrip-2026-08-13): touch-policy always
// makes a missing physical touch surface as the MISLEADING CKR_USER_NOT_LOGGED_IN (rv 0x101).
// The UI must render "touch the key", never a wrong "wrong PIN" story. Single source: hw_signer.TOUCH_HINT.
export const TOUCH_HINT =
  'The key was not touched. A missing physical touch on a YubiKey with touch-policy always ' +
  'reports as "user not logged in" — it is NOT a wrong PIN. Put a finger on the metal and run the step again.';

// Error vocabulary — classifier output, drives the refusal boxes. Every entry honest, no retries
// hidden behind any of them: a ceremony mutation never blind-retries (the key either moved or it did not).
export const HWKEY_REFUSALS = {
  unknown_action: { code: 400, plain: 'Not a hardware-key flow step. Closed set: ' + HWKEY_ACTIONS.join(', ') + '.' },
  bad_serial: { code: 400, plain: 'A YubiKey serial is 4-12 digits — shown by Detect, never typed from memory.' },
  bad_hex: { code: 400, plain: 'A hardware Ed25519 public key is exactly 64 hex characters (32 raw bytes).' },
  bad_pubkey_id: { code: 400, plain: 'pubkey_id must look like ed25519:<base64> — copy it from a proof, do not type it.' },
  bad_agent_id: { code: 400, plain: 'agent_id: 1-64 chars of letters, digits, dot, dash, colon.' },
  bad_route: { code: 400, plain: 'Provision routes are a closed set: generate (keygen ON the device) or import (PKCS#8 PEM fallback).' },
  bad_reason: { code: 400, plain: 'Revoke reasons are a closed set: rotated, retired, compromised.' },
  bad_file: { code: 400, plain: 'Key/certificate FILES are bare filenames under the custody dir (ops/hwkey-imports), ending .pem/.key/.pk8 — no paths.' },
  bad_json: { code: 400, plain: 'Body must be a JSON object with exactly the fields this step names.' },
  no_pin: { code: 400, plain: 'The ceremony PIN is missing. It never crosses this window: export ZEPHYR_HWKEY_PIN=... for the launcher server process (server env only), then retry. The PIN is never an argument and never logged.' },
  prod_guard: { code: 403, plain: 'Refused: this window writes the staging keys dir only. The PROD registry (/data/zephyr/keys) needs BOTH the explicit body flag i_understand_this_is_prod AND the server booted with SEAMS_HWKEY_ALLOW_PROD=1. Nothing was written.' },
  no_key: { code: 409, plain: 'No YubiKey token present. Insert it and run Detect. Nothing was modified.' },
  no_module: { code: 503, plain: 'No PKCS#11 module (libykcs11) found on this host, or the zephyr package is not importable by SEAMS_HWKEY_PYTHON. Install yubico-piv-tool / point SEAMS_HWKEY_ZEPHYR at the zephyr checkout. Nothing was modified.' },
  empty_slot: { code: 409, plain: 'Slot 9a is empty — provision it first (step 2). Registration takes no key nobody read off a device.' },
  populated: { code: 409, plain: 'Slot 9a ALREADY HOLDS A KEY — refusing to overwrite. Rotation is an explicit ceremony (revoke the old anchor first), not a re-provision.' },
  identity: { code: 409, plain: 'Byte-identity proof FAILED — the device does not hold the exact expected key. No proof was written and nothing can register. The two keys are NOT identical.' },
  fail_closed: { code: 409, plain: 'FAIL CLOSED: the ceremony expected one key and the device answers another. Nothing fell back to software, nothing was written.' },
  cli_error: { code: 400, plain: 'The ceremony CLI refused. Its verbatim words are shown; nothing was retried.' },
  hwkey_timeout: { code: 504, plain: 'The step timed out (the key was likely never touched). A vendor operation may still be in flight — re-read Detect before re-running. Nothing was retried.' },
  hwkey_unavailable: { code: 503, plain: 'The ceremony sidecar could not start on this host. Nothing was modified.' },
  consent_required: { code: 403, plain: 'The ceremony CLI stopped for consent. Its words are shown verbatim below — read them, then re-run only with the agreement the tool names. Nothing was written.' },
  pin_failed: { code: 403, plain: 'The card REFUSED THE PIN. HARD STOP: exactly one attempt was made and this launcher never auto-retries a PIN. A YubiKey PIV PIN blocks permanently after 3 cumulative wrong tries. Do NOT re-run to retry: verify the PIN at its source first; if the PIN is blocked, recovery is a PUK reset — not another guess.' },
  generated_unproven: { code: 409, plain: 'GENERATED, UNPROVEN — the honest state is INCONCLUSIVE, not failed: the device key was created but this run could not read it back. Do NOT re-provision (it would be refused anyway): run the MINT step, which re-reads the card in a fresh process and mints the proof WITHOUT any key write.' },
  attrs_blind: { code: 409, plain: 'The PKCS#11 module is ATTRS-BLIND on this card class: it refuses every public-material attribute on the slot-9a object. Not an empty slot, not a key failure — the cert-carrier route (the MINT step) reads the pubkey from the slot certificate instead. Nothing was written.' },
  key_no_cert: { code: 409, plain: 'The piv layer sees a key in slot 9a while PKCS#11 shows no certificate for it (key-no-cert). The key is there; the certificate is missing: run the MINT step — it materializes the certificate and writes NO key. Nothing was written.' },
  cert_already_present: { code: 409, plain: 'The slot-9a certificate is already present — nothing needed writing. This is the honest end-state of the cert-carrier route, not an error.' },
  anchor_unpinned: { code: 409, plain: 'The registry read succeeded but no software-root anchor is pinned for this run (trusted:false), so nothing can be trusted. Boot the launcher through ~/.zephyr/launcher-with-pin.sh — it exports ZEPHYR_HUMAN_ROOT_ANCHOR for the ceremony children. Nothing was written.' },
};

// amendment (c), panel-fold 2026-11-09: the CLI's CONSENT exit code. It is a result CLASS, decided
// by the child's exit code in the sidecar - never a string match in classifyHwkeyError, and never
// rendered under a system-error banner. The copy itself rides VERBATIM from the CLI in consent_copy.
export const HWKEY_RC_CONSENT = 20;

/**
 * The UI result-view classifier (Hardware tab render path, shared by app.js and the battery).
 * Maps a sidecar/server response body to exactly one banner class:
 *   - { kind: 'consent', copy } - the consent copy, VERBATIM, rendered as consent truth;
 *   - { kind: 'error', ... }    - the honest refusal banner (named class + plain + verbatim);
 *   - { kind: 'ok' }            - success.
 * The UI MUST branch on kind; only 'error' may render under the system-error banner.
 */
export function hwkeyResultView(body) {
  const bd = body && typeof body === 'object' ? body : {};
  if (bd.error === 'consent_required') {
    return { kind: 'consent', name: 'consent_required', copy: String(bd.consent_copy || ''), verbatim: String(bd.consent_copy || '') };
  }
  const INCONCLUSIVE = ['generated_unproven', 'attrs_blind', 'key_no_cert', 'cert_already_present', 'touch', 'anchor_unpinned'];
  // 2026-11-10 cold-key staging: honest device/registry STATES with a named recovery — never
  // the red error banner, never green. pin_failed is deliberately NOT here: a refused PIN is a
  // hard stop (3-strike PIV lockout) and must read as an error that dares no re-run.
  if (bd.error && INCONCLUSIVE.includes(String(bd.error))) {
    return { kind: 'inconclusive', name: String(bd.error), copy: String(bd.plain || bd.message || ''), verbatim: String(bd.verbatim || '') };
  }
  if (bd.error) {
    return { kind: 'error', name: String(bd.error), copy: String(bd.plain || bd.message || ''), verbatim: String(bd.verbatim || '') };
  }
  // rc-0 honest states: verify completed but the chain is NOT trusted -> amber, not green.
  if (bd.ok === true && bd.trusted === false) {
    return { kind: 'inconclusive', name: 'anchor_unpinned', copy: String(bd.detail || 'verify: trusted:false — no root anchor is pinned for this run; boot the launcher via ~/.zephyr/launcher-with-pin.sh and re-verify'), verbatim: String(bd.detail || '') };
  }
  return { kind: 'ok', name: null, copy: '', verbatim: '' };
}

// closed-set field shapes (string-validated here; the CLI re-validates independently — two doors)
const RE = {
  serial: /^[0-9]{4,12}$/,
  hex64: /^[0-9a-f]{64}$/,
  pubkeyId: /^ed25519:[A-Za-z0-9+/=]{8,88}$/,
  agentId: /^[A-Za-z0-9][A-Za-z0-9.:\-]{0,63}$/,
  filename: /^[A-Za-z0-9][A-Za-z0-9._\-]{0,63}\.(pem|key|pk8)$/,
};

const refusal = (name) => ({ refusal: { name, code: HWKEY_REFUSALS[name].code, plain: HWKEY_REFUSALS[name].plain } });

/**
 * Validate a flow request and build the CLI argv (without the global --keys-dir/--json flags —
 * the sidecar injects those, so no caller can steer the staging dir).
 * opts: { allowProd: boolean, importDir: string }
 * Returns { argv, timeoutMs, prod } or { refusal }.
 */
export function validateHwkey(action, body = {}, opts = {}) {
  if (!HWKEY_ACTIONS.includes(action)) return refusal('unknown_action');
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return refusal('bad_json');
  const importDir = String(opts.importDir || 'ops/hwkey-imports').replace(/\/+$/, '');
  const file = (name) => {
    if (typeof name !== 'string' || !RE.filename.test(name)) return null;
    return importDir + '/' + name; // containment by construction: basename-only
  };

  switch (action) {
    case 'detect':
      return { argv: ['detect'], timeoutMs: 20000, prod: false };
    case 'status':
      return { argv: ['status'], timeoutMs: 20000, prod: false };

    case 'provision': {
      const allowed = ['serial', 'route', 'import_file', 'i_understand_this_is_prod'];
      if (!onlyKeys(body, allowed)) return refusal('bad_json');
      if (!RE.serial.test(body.serial)) return refusal('bad_serial');
      if (!PROVISION_ROUTES.includes(body.route)) return refusal('bad_route');
      const argv = ['provision-9a', '--serial', body.serial, '--route', body.route];
      if (body.route === 'import') {
        const f = file(body.import_file);
        if (!f) return refusal('bad_file');
        argv.push('--import-file', f);
      } else if (body.import_file) {
        return refusal('bad_json'); // generate cannot carry a file
      }
      return withProd({ argv, timeoutMs: 45000 }, body, opts); // touch latency lives here
    }

    case 'mint': {
      // mint-proof-9a (2026-11-10 cold-key staging): the recovery verb. Re-reads the card key
      // in a FRESH process and mints the proof; the ONLY piv write it may perform is
      // certificate materialization — it NEVER writes a key and refuses FAIL CLOSED on mismatch.
      // readback-9a (its internal reader child) stays hidden behind the CLI.
      const allowed = ['serial', 'i_understand_this_is_prod'];
      if (!onlyKeys(body, allowed)) return refusal('bad_json');
      if (!RE.serial.test(body.serial)) return refusal('bad_serial');
      return withProd({ argv: ['mint-proof-9a', '--serial', body.serial], timeoutMs: 45000 }, body, opts);
    }

    case 'pair': {
      const allowed = ['serial', 'import_file', 'expect_pubkey_hex', 'i_understand_this_is_prod'];
      if (!onlyKeys(body, allowed)) return refusal('bad_json');
      if (!RE.serial.test(body.serial)) return refusal('bad_serial');
      const f = file(body.import_file);
      if (!f) return refusal('bad_file');
      if (!RE.hex64.test(body.expect_pubkey_hex || '')) return refusal('bad_hex');
      const argv = ['provision-9a', '--serial', body.serial, '--route', 'import',
        '--import-file', f, '--expect-pubkey-hex', body.expect_pubkey_hex, '--pair'];
      return withProd({ argv, timeoutMs: 45000 }, body, opts);
    }

    case 'register': {
      const allowed = ['pubkey_hex', 'agent_id', 'software_root_key_file', 'i_understand_this_is_prod'];
      if (!onlyKeys(body, allowed)) return refusal('bad_json');
      if (!RE.hex64.test(body.pubkey_hex || '')) return refusal('bad_hex');
      if (!RE.agentId.test(body.agent_id || '')) return refusal('bad_agent_id');
      const f = file(body.software_root_key_file);
      if (!f) return refusal('bad_file');
      const argv = ['register-hardware-anchor', '--pubkey-hex', body.pubkey_hex,
        '--agent-id', body.agent_id, '--software-root-key-file', f];
      return withProd({ argv, timeoutMs: 20000 }, body, opts);
    }

    case 'verify': {
      const allowed = ['pubkey_hex', 'check_device'];
      if (!onlyKeys(body, allowed)) return refusal('bad_json');
      if (!RE.hex64.test(body.pubkey_hex || '')) return refusal('bad_hex');
      const argv = ['verify-hardware-anchor', '--pubkey-hex', body.pubkey_hex];
      if (body.check_device === true) argv.push('--check-device');
      return { argv, timeoutMs: 25000, prod: false };
    }

    case 'revoke': {
      const allowed = ['pubkey_id', 'reason', 'software_root_key_file', 'i_understand_this_is_prod'];
      if (!onlyKeys(body, allowed)) return refusal('bad_json');
      if (!RE.pubkeyId.test(body.pubkey_id || '')) return refusal('bad_pubkey_id');
      if (!REVOKE_REASONS.includes(body.reason)) return refusal('bad_reason');
      const f = file(body.software_root_key_file);
      if (!f) return refusal('bad_file');
      const argv = ['revoke-hardware-anchor', '--pubkey-id', body.pubkey_id,
        '--reason', body.reason, '--software-root-key-file', f];
      return withProd({ argv, timeoutMs: 20000 }, body, opts);
    }

    case 'sign': {
      // poster publish ceremony (seams-launcher-sign-verb-v0): the WHOLE gate is the pure
      // validator — closed-set bundle + rehash of the received bytes + local fingerprint pin —
      // refusing BEFORE any display-and-touch. No prod surface: signing writes nothing (the
      // touch is the gate), so withProd does not apply here by design.
      return validateSignBundle(body, opts);
    }

    default:
      return refusal('unknown_action');
  }
}

const onlyKeys = (body, allowed) => Object.keys(body).every((k) => allowed.includes(k));

// the prod double-gate, launcher edge (keymint.py:52 precedent). EITHER gate missing => staging.
// BOTH present => the CLI itself STILL re-guards; this never bypasses, it only authorizes the flag.
function withProd(built, body, opts) {
  const want = body.i_understand_this_is_prod === true;
  if (!want) return { ...built, prod: false };
  if (opts.allowProd !== true) return refusal('prod_guard');
  return { ...built, prod: true };
}

/**
 * Classify the CLI's verbatim stderr into honest vocabulary. Ordering matters: the touch signal
 * (rv 0x101 / CKR_USER_NOT_LOGGED_IN / the CLI's own TOUCH_HINT) outranks everything, because
 * its raw text LIES ("not logged in") and the UI must show the truth instead.
 * Returns { name, code, plain, verbatim }.
 */
export function classifyHwkeyError(text) {
  const s = String(text || '');
  const hit = (re) => re.test(s);
  let name = 'cli_error';
  // 2026-11-10 cold-key staging — the wrong-PIN truth must outrank the touch heuristic. The
  // CLI C_Login refusal carries 'rv 0x101' in its DETAIL on EVERY login failure, so a genuinely
  // wrong PIN previously classified as 'touch' — an invitation to re-run into the 3-strike PIV
  // PIN lockout. The rv hex is the machine truth: wrong/invalid PIN = the rv 0xA0..0xA2 family;
  // missing touch = 0x101 / the CLI's own TOUCH_HINT wording.
  if (hit(/CKR_PIN_INCORRECT|CKR_PIN_INVALID|CKR_PIN_LOCKED|CKR_PIN_BLOCKED|rv[= ]0*x?0*(?:[Aa]0|[Aa]1|[Aa]2)\b|pin (incorrect|blocked|locked)|tries? (remaining|left)/i)) name = 'pin_failed';
  else if (hit(/GENERATED, UNPROVEN/i)) name = 'generated_unproven';
  else if (hit(/attrs.?blind/i)) name = 'attrs_blind';
  else if (hit(/certificate-already-present|certificate is already present/i)) name = 'cert_already_present';
  else if (hit(/key-no-cert|no slot-9A certificate|slot-9A certificate is missing/i)) name = 'key_no_cert';
  else if (hit(/no root anchor is configured|root anchor.{0,40}pin/i)) name = 'anchor_unpinned';
  else if (hit(/CKR_USER_NOT_LOGGED_IN|rv[= ]0x101|not touched|physical touch|finger on the metal/i)) name = 'touch';
  else if (hit(/ALREADY HOLDS A KEY/i)) name = 'populated';
  else if (hit(/BYTE-IDENTITY PROOF FAILED|byte-match/i)) name = 'identity';
  else if (hit(/FAIL CLOSED/i)) name = 'fail_closed';
  else if (hit(/slot 9a is empty|no key object/i)) name = 'empty_slot';
  else if (hit(/PROD keys dir|--i-understand-this-is-prod/i)) name = 'prod_guard';
  else if (hit(/no token present|insert the yubikey/i)) name = 'no_key';
  else if (hit(/no pkcs#11 module|cannot load pkcs#11|libykcs11|No module named/i)) name = 'no_module';
  else if (hit(/no PIN/i)) name = 'no_pin';
  const base = name === 'touch' ? { name, code: 409, plain: TOUCH_HINT } : { name, code: HWKEY_REFUSALS[name].code, plain: HWKEY_REFUSALS[name].plain };
  return { ...base, verbatim: s.trim().slice(0, 400) }; // the CLI's words, verbatim, always shown alongside
}

/**
 * status() output -> the view model the Hardware tab renders. Honesty tags are the POINT:
 * rows the CLI read from the device/registry THIS run are verified (machinery check ran this
 * session, through this launcher's child); rows that are the CLI's or the device's own claims
 * (touch_policy_always_requested, paired_with chains) stay asserted. Trust model is stated
 * verbatim from the CLI: any-of-N union of pinned roots, NOT M-of-N.
 */
export function statusModel(status) {
  const model = { at: Date.now(), anchors: [], proofs: [], devices: [], trustModel: status && status.trust_model || null, error: (status && status.error) || null };
  for (const a of (status && status.anchors) || []) {
    model.anchors.push({ ...a, tag: a.registered && a.status === 'active' ? 'verified' : 'asserted',
      note: a.status === 'active' ? 'registry read by this session\'s zephyr.hwkey run' : 'non-active anchor confers NO trust (G1)' });
  }
  for (const p of (status && status.proofs) || []) {
    model.proofs.push({ ...p, paired: (p.paired_with || []).length > 0,
      tag: p.registry_status === 'active' ? 'verified' : 'asserted',
      note: 'proof was minted by reading the device itself' });
  }
  for (const k of ((status && status.detect) && status.detect.keys) || []) {
    model.devices.push({ ...k, tag: 'verified', note: 'token list read by this session\'s run' });
  }
  return model;
}

/**
 * The flow stepper the UI renders — state machine of the ceremony, pure (input: status model +
 * last results; output: step states). Steps unlock in order; verification stays re-runnable.
 */
export function flowSteps(model, last) {
  const devices = model.devices.length ? model.devices : [];
  const populated = devices.some((d) => d.slot_9a === 'populated');
  const keyNoCert = devices.some((d) => d.slot_9a === 'key-no-cert');
  const proof = (model.proofs || [])[0] || null;
  const paired = !!proof && ((proof.paired_with || []).length > 0 || proof.paired === true);
  const registered = !!proof && proof.registry_status === 'active';
  const dual = (model.anchors || []).filter((a) => a.status === 'active').length >= 2;
  return [
    { id: 'detect', label: 'Detect the key', done: devices.length > 0, detail: devices.map((d) => d.serial + ' · slot 9a ' + d.slot_9a).join(' — ') || 'no token read yet' },
    { id: 'provision', label: 'Provision slot 9a', done: populated || keyNoCert || !!proof, detail: keyNoCert && !proof ? 'key present, certificate MISSING (key-no-cert) — do NOT re-provision: use the mint step' : proof ? 'route ' + proof.route : 'generate on the key, or import a PKCS#8 PEM' },
    { id: 'mint', label: 'Mint the on-device proof', done: !!proof, detail: proof ? 'proof on file · registry ' + (proof.registry_status || 'unregistered') : 'mint-proof-9a: fresh-process card read; cert materialization only, NEVER a key write — the recovery for GENERATED-UNPROVEN / key-no-cert / attrs-blind' },
    { id: 'pair', label: 'Pair the second key', done: paired, optional: true, detail: paired ? 'second key proven byte-identical' : 'optional: same PEM onto a second key, byte-identity proven or refused' },
    { id: 'register', label: 'Register the hardware anchor', done: registered, detail: registered ? 'registry: human · hardware · active' : 'needs an on-device proof; vouched by the software root' },
    { id: 'verify', label: 'Verify dual-anchor', done: dual, detail: dual ? 'two active roots, any-of-N' : 'status lists each pinned root with its own status' },
    { id: 'revoke', label: 'Revoke', done: false, always: true, detail: 'anchor-trusted credential; no un-revoke' },
  ];
}

// --- PIN lifecycle (spec amendment (a) clause, MAC FORGE 2026-11-10) --------------------------
// 'The server clears the PIN when a step ends (retain only in-flight).' The ceremony PIN enters
// the launcher ONLY as the server process environment at boot; createPinVault() ADOPTS it there
// (deleting the env entry immediately), so it never rides process.env for the server lifetime.
// Each step receives a one-use in-flight token carrying the value to the single spawn site;
// endStep() clears the server-side slot AND sweeps any late process.env copy. Pure like the rest
// of this layer: no fs, no child_process; the closure is the only holder and it never serializes.
export const HWKEY_PIN_ENV = 'ZEPHYR_HWKEY_PIN';

export function createPinVault(opts = {}) {
  let secret = null;
  let adopted = false;
  const IDLE_MS = Math.max(10, Number(opts.idleMs || process.env.SEAMS_HWKEY_PIN_IDLE_MS || 120000));
  const flights = []; // the refcount IS this array; each flight owns exactly one read-once token
  const closeFlight = (f) => {
    if (f.done) return;
    f.done = true; f.spent = true; f.value = null;
    if (f.timer) { clearTimeout(f.timer); f.timer = null; }
    delete process.env[HWKEY_PIN_ENV]; // wherever a step closes, a late env copy is swept with it
  };
  return {
    adoptedFromEnv() {
      const v = process.env[HWKEY_PIN_ENV];
      if (typeof v === 'string' && v !== '') { secret = v; adopted = true; }
      delete process.env[HWKEY_PIN_ENV];
      return adopted;
    },
    beginStep(step = {}) {
      if (secret === null) return null;
      const now = Date.now();
      for (let i = flights.length - 1; i >= 0; i--) { // idle sweep: a forgotten step dies on its TTL
        if (now - flights[i].born >= flights[i].ttlMs) { closeFlight(flights[i]); flights.splice(i, 1); }
      }
      const f = { born: now, ttlMs: Math.max(10, Number(step.ttlMs) || IDLE_MS), value: secret, done: false, spent: false, timer: null };
      f.timer = setTimeout(() => { closeFlight(f); const i = flights.indexOf(f); if (i >= 0) flights.splice(i, 1); }, f.ttlMs + 5);
      if (f.timer.unref) f.timer.unref();
      flights.push(f);
      // MAC FORGE round 2 (red-team R3): READ-ONCE token - the value leaves the flight exactly once
      // (the single spawn-site read); every later read sees undefined. Round 2 also made the vault
      // REFCOUNTED: concurrent steps each carry their own token and endStep() closes the OLDEST
      // open step only - one step ending must never blindside another still running. 'Retain only
      // in-flight' bounds visibility and replication (env, tokens, children); the vault keeps the
      // PIN privately for the lifetime of the ceremony - it is the holder, never a leak surface.
      return { get [HWKEY_PIN_ENV]() { if (f.done || f.spent) return undefined; f.spent = true; const v = f.value; f.value = null; return v; } };
    },
    endStep() {
      const f = flights.find((x) => !x.done); // refcounted: close the oldest open step only
      if (f) { closeFlight(f); const i = flights.indexOf(f); if (i >= 0) flights.splice(i, 1); }
      delete process.env[HWKEY_PIN_ENV]; // belt: clear-on-step-end is unconditional
    },
    // R2 (red-team): the vault redacts at the server's RESPONSE boundary. A CLI echoing the PIN
    // into its stderr - which the honest vocabulary carries VERBATIM to the window - can never
    // carry the PIN out. Deep clone, never mutate the original; redaction outlives every step:
    // the vault never forgets the value, it only ever stops HANDING it out.
    redact(data) {
      if (secret === null) return data;
      const cut = (s) => s.split(secret).join('[redacted-hwkey-pin]');
      const walk = (v, depth) => {
        if (typeof v === 'string') return cut(v);
        if (v instanceof Error) return cut(String(v.stack || v.message || v));
        if (v === null || typeof v !== 'object' || depth >= 12) return v;
        if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
        const o = {};
        for (const [k, val] of Object.entries(v)) o[walk(k, depth + 1)] = walk(val, depth + 1);
        return o;
      };
      return walk(data, 0);
    },
    state() { return { adopted, inFlight: flights.some((f) => !f.done) }; }, // introspection, never the value
    toJSON() { return { adopted, inFlight: flights.some((f) => !f.done) }; },
  };
}
