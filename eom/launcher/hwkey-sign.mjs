// Seams launcher — poster-ceremony SIGN sidecar. The ceremony half for the `sign` verb
// (spec seams-launcher-sign-verb-v0, bound 2026-12-07). Server-side (imports the spawn sidecar);
// the pure validation/fingerprint/rehash half is hwkey-sign-core.mjs (browser-safe, shared with
// the window and the battery).
//
// Contract with server.mjs: runSign(built, opts) -> Promise<{http, body}>. `built` comes from
// validateSignBundle() (via validateHwkey('sign', ...)). This module:
//   - REHASHES THE RAW RECEIVED BYTES AGAIN, sidecar-local, immediately before the single spawn
//     (council fold, trickster-supported: the rehash gate operates on the raw buffer BEFORE any
//     python spawn and does NOT ride the validateHwkey argv-passthrough for payload bytes). A
//     mismatch here answers rehash_mismatch with ZERO sign invocations — falsifier 1;
//   - reaches the ceremony host through EXACTLY ONE call to the family's single python spawn
//     site (runHwkey): the sidecar remains the SOLE python-spawn site (I4), amendments (a) env
//     allowlist, (b) detached process-group + kill(-pid), (c) exit-20 consent ride it verbatim;
//   - honors I3: one invocation, ever. No retry path exists in this file — a timeout is an
//     honest terminal (runHwkey kills the group and says so); the only re-ask is a NEW request;
//   - FAILS CLOSED on the wrong key: the signing host's answer is re-checked against the LOCAL
//     fingerprint pin before any record is emitted (the device's word is asserted, never vouched);
//   - emits the provenance record (hwkey-sign-core.signRecord), honesty 'asserted' (I2), and
//     appends it to the ops-dir sign ledger (public ids + signature bases only, I1 — never the
//     payload bytes, never display copy, never the PIN);
//   - requires the PIN in flight (slot 9a is PIN-policy ALWAYS, Erah's hand 2026-12-07): no PIN
//     means the touch path never opens (no_pin, zero invocations).
//
// LOCATION-BLIND BY CONSTRUCTION (L2, falsifier 2): nothing here reads or branches on any host,
// transport, or origin fact. Poster over Tailnet and the future all-local single-device producer
// on loopback hit this exact code — the battery proves it by call-count and structural coverage.
import fs from 'node:fs';
import { runHwkey, classifyHwkeyError } from './hwkey-sidecar.mjs';
import { sha256Hex, fingerprintPubkey, signRecord, SIGN_REFUSALS } from './hwkey-sign-core.mjs';

const refusalBody = (name, extra = {}) => ({
  error: name, plain: SIGN_REFUSALS[name].plain, honesty: 'asserted', ...extra,
});

/**
 * Run one poster-publish signing ceremony. Exactly one sign invocation per accepted request.
 * opts: { python, zephyrDir, keysDir, module, registryFile, env, timeoutMs, recordFile,
 *         pinnedFingerprint }
 */
export async function runSign(built, opts = {}) {
  // the door: only a validated sign bundle may pass. Malformed built shapes never spawn (I5).
  if (!built || built.sign !== true || !Array.isArray(built.argv) || built.argv[0] !== 'sign-9a') {
    return { http: 400, body: { error: 'bad_json', message: 'Unvalidated request reached the sign sidecar.', honesty: 'asserted' } };
  }
  const name = built.argv[built.argv.indexOf('--digest') + 1];
  const hex64 = /^[0-9a-f]{64}$/;
  if (typeof name !== 'string' || !hex64.test(name)) {
    return { http: 400, body: refusalBody('bad_digest') };
  }

  // --- THE sidecar-local rehash gate (falsifier 1's enforced half): hash the raw received bytes
  // with the launcher's own pure implementation BEFORE any python spawn. Mismatch => the touch
  // path never opens; the sign invocation count stays zero; nothing retries.
  const bytes = built.payloadBytes;
  if (!(bytes instanceof Uint8Array) || bytes.length === 0 || sha256Hex(bytes) !== name) {
    return { http: 409, body: refusalBody('rehash_mismatch') };
  }
  // the local fingerprint gate, re-run at the spawn edge (same derivation, never an import):
  const fp = fingerprintPubkey(built.pubkey_hex);
  const pin = built.pinned_fingerprint;
  if (!fp || fp !== pin) {
    return { http: 409, body: refusalBody('fingerprint_mismatch') };
  }
  // PIN ALWAYS (D2): the ceremony never opens without the PIN in flight. The value itself is
  // carried by the server-built env through the sidecar allowlist — never argv, never logs (I1).
  const pinInFlight = opts.env && typeof opts.env.ZEPHYR_HWKEY_PIN === 'string' && opts.env.ZEPHYR_HWKEY_PIN !== '';
  if (!pinInFlight) {
    return { http: 400, body: refusalBody('no_pin') };
  }

  // ONE invocation, ever (I3). runHwkey owns the spawn: allowlist env, detached group, bounded
  // timeout with group kill, exit-20 consent, verbatim stderr — all amendments inherited verbatim.
  const r = await runHwkey('sign', built, opts);

  if (r.http === 200 && r.body && r.body.ok === true) {
    // fail closed on the wrong key: re-derive the answering device's fingerprint LOCALLY and
    // compare with the pin BEFORE anything is emitted or recorded.
    const answered = typeof r.body.pubkey_hex === 'string' ? r.body.pubkey_hex : built.pubkey_hex;
    if (fingerprintPubkey(answered) !== pin || answered !== built.pubkey_hex) {
      return { http: 409, body: refusalBody('key_mismatch', { verbatim: String(r.body.signature_hex || '').slice(0, 0) }) };
    }
    if (typeof r.body.signature_hex !== 'string' || !/^[0-9a-f]{128}$/.test(r.body.signature_hex)) {
      return { http: 502, body: { error: 'cli_error', plain: 'The signing host answered without a 64-byte Ed25519 signature.', verbatim: '', honesty: 'asserted' } };
    }
    let record;
    try {
      record = signRecord({
        content_id: built.content_id,
        digest: name,
        pubkey_hex: answered,
        signature_hex: r.body.signature_hex,
        serial: typeof r.body.serial === 'string' ? r.body.serial : (typeof built.argv[built.argv.indexOf('--serial') + 1] === 'string' ? built.argv[built.argv.indexOf('--serial') + 1] : ''),
      });
    } catch {
      return { http: 502, body: { error: 'cli_error', plain: 'The signing host answered with material that cannot become a provenance record.', honesty: 'asserted' } };
    }
    // provenance ledger append (ops dir): the record carries public ids and the signature base
    // only (I1). A ledger failure never fabricates the ceremony result; it fails the emit closed.
    if (opts.recordFile) {
      try { fs.appendFileSync(opts.recordFile, JSON.stringify(record) + '\n'); }
      catch { return { http: 503, body: { error: 'hwkey_unavailable', message: 'The sign ledger could not be written; the signature was not emitted.', honesty: 'asserted' } }; }
    }
    // I2: whatever the CLI claims, the launcher is PRODUCER only — 'asserted', never 'verified'.
    return {
      http: 200,
      body: {
        ok: true,
        honesty: 'asserted',
        honesty_note: 'ceremony produced through this launcher session; verification authority stays with poster verify + the offline verifier (rail 1)',
        record,
        display: { content_id: built.content_id, digest: name, pubkey_fingerprint: fp, serial: record.serial },
      },
    };
  }
  // non-2xx from the spawn site already carries the honest vocabulary; classify any raw text that
  // arrived without one (the same classifier as the setup verbs — the touch truth outranks it).
  if (!r.body || !r.body.error) {
    const c = classifyHwkeyError(r.body && (r.body.verbatim || r.body.message) || '');
    return { http: c.code, body: { error: c.name, plain: c.plain, verbatim: c.verbatim, honesty: 'asserted' } };
  }
  return r;
}
