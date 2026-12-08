// Seams launcher — poster-ceremony SIGN verb, pure core. ZERO deps, browser-safe (no node
// imports, no node:crypto): the fingerprint and the rehash must run through the SAME pure
// implementation in the window and on the server. The ruling (decision/erah-signing-leg-decisions-
// 20261207 D3) is explicit: the launcher displays the content digest + fingerprint and hashes the
// received bytes ITSELF — never trusting the sender hash. And per the council fold (gate 7354ae9a)
// the fingerprint is a LOCAL contract, not an import: lib/sign.mjs:122-124 lives in the poster
// tree and does NOT resolve in this checkout, so the scheme is implemented locally here and
// pinned by its test vector — sha256 over the raw 32-byte pubkey, first 16 bytes hex.
//
// Ceremony (poster publish, the estate's first genuine production hardware C_Sign):
//   poster freezes the canonical payload (content_id + venue hashes) -> bundle travels (Tailnet
//   or loopback — the interface is LOCATION-BLIND by construction, L2: publisher and launcher
//   co-located on one device must use these exact verbs) -> this core validates + rehashes ->
//   Erah touches -> the on-device Ed25519 signature returns -> poster submit-publish verifies
//   against the pinned fingerprint. The launcher is producer only (rail 1): emitted records are
//   'asserted', never 'verified'; verification authority stays with poster verify + the offline
//   verifier (I2).
//
// This verb is DISTINCT from the sibling `sign-version` custody-ledger verb
// (hwkey-sign-version-verb-v0, bound 2026-11-19): different ceremony, different record schema,
// neither subsumes the other. The two record shapes are pinned by the distinctness test.
//
// Inherited invariants: I1 (no key material/PIN/PUK in argv, logs, records — public ids, digests,
// signature bases only), I3 (one touch one signature — every gate here runs BEFORE the touch
// path; nothing retries), I5 (no signing oracle — closed-set fields, closed shapes, payload cap;
// mismatch refuses before any display-and-touch).

// --- pinned key material (public by design; Erah re-pin 2026-12-07, D1/D2 of the signing-leg ruling)
export const PINNED_PUBKEY_HEX = 'b642d75153c18f51131c7142801eb4702e1ec977e9ce3ab40b29986c62f84d12';
export const PINNED_FINGERPRINT = '0d40a055beabfbbcdb427a2c82cb34a2';

// record identity: the poster publish ceremony. `kind`/`ceremony` name it against the
// sign-version ledger record forever (falsifier 3).
export const SIGN_RECORD_KIND = 'sign';
export const SIGN_CEREMONY = 'poster-publish';

// the rehash gate's payload cap mirrors the server body cap — a bundle is a poster post, not a blob
export const SIGN_PAYLOAD_MAX_BYTES = 64 * 1024;

const RE = {
  hex64: /^[0-9a-f]{64}$/,
  hex128: /^[0-9a-f]{128}$/,
  hex32: /^[0-9a-f]{32}$/,
  serial: /^[0-9]{4,12}$/,
  contentId: /^[A-Za-z0-9][A-Za-z0-9.:_\-]{0,127}$/,
  // canonical base64 only: length%4, standard alphabet, '=' padding only in the canonical
  // trailing positions. A malleable re-encoding is malformed, not a rehash miss.
  b64: /^[A-Za-z0-9+/]+={0,2}$/,
  displayKey: /^[A-Za-z0-9_\-]{1,32}$/,
};

// refusal classes for the sign edge — same shape as hwkey-core's table (code + plain), authored
// locally so this module stays import-free (browser-safe); hwkey-core delegates the 'sign'
// action here and reuses the classifier for CLI stderr.
export const SIGN_REFUSALS = {
  bad_digest: { code: 400, plain: 'A declared digest is exactly 64 lowercase hex characters — sha256 of the canonical payload, copy it from the poster freeze, do not type it.' },
  bad_fingerprint: { code: 400, plain: 'A poster-scheme fingerprint is exactly 32 lowercase hex characters (first 16 bytes of sha256 over the raw pubkey).' },
  bad_payload: { code: 400, plain: 'payload_b64 must be canonical base64 of the frozen bytes, at most 64 KiB decoded. The launcher hashes these bytes itself; nothing trusted a sender hash to get here.' },
  bad_content_id: { code: 400, plain: 'content_id: 1-128 chars of letters, digits, dot, colon, underscore, dash — first character alphanumeric. Copy it from the poster freeze.' },
  bad_display: { code: 400, plain: 'display is a flat map of short display strings (keys [A-Za-z0-9_-]{1,32}, values ≤ 200 chars). Display copy is rendered, never signed, never an argument.' },
  rehash_mismatch: { code: 409, plain: 'REFUSED BEFORE DISPLAY-AND-TOUCH: the bytes received do not hash to the declared digest. The sender hash was NOT trusted — this launcher re-hashed the received bytes itself and they do not match. Nothing was signed, the key was NOT touched, nothing was retried.' },
  fingerprint_mismatch: { code: 409, plain: 'REFUSED BEFORE DISPLAY-AND-TOUCH: the fingerprint derived LOCALLY from the bundle pubkey does not match the bundle\'s pinned fingerprint or this launcher\'s pinned fingerprint. The key the poster names is not the key this launcher pins. Nothing was signed, the key was NOT touched.' },
  key_mismatch: { code: 409, plain: 'FAIL CLOSED: the signing host answered with a key whose locally-derived fingerprint is not the pinned one. No signature from the wrong key is emitted or recorded; nothing was retried.' },
  no_pin: { code: 400, plain: 'The ceremony PIN is missing. Slot 9a is PIN-policy ALWAYS (Erah regenerated it by hand 2026-12-07): export ZEPHYR_HWKEY_PIN=... for the launcher server process (server env only), then retry. The PIN is never an argument and never logged.' },
  bad_json: { code: 400, plain: 'Body must be a JSON object with exactly the fields this step names: payload_b64, content_id, declared_digest, pubkey_hex, pinned_fingerprint, optional serial, optional display.' },
  bad_hex: { code: 400, plain: 'A hardware Ed25519 public key is exactly 64 hex characters (32 raw bytes).' },
  bad_serial: { code: 400, plain: 'A YubiKey serial is 4-12 digits — shown by Detect, never typed from memory.' },
};
const refusal = (name) => ({ refusal: { name, code: SIGN_REFUSALS[name].code, plain: SIGN_REFUSALS[name].plain } });

// --- pure sha256 (FIPS 180-4, browser-safe, zero deps). The rehash gate and the fingerprint must
// run through this SAME code on server and window; node:crypto is not window-available, so the
// battery pins this implementation against node:crypto on boundary vectors.
const K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];
function sha256Bytes(msg) {
  const bytes = typeof msg === 'string' ? new TextEncoder().encode(msg) : Uint8Array.from(msg);
  const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const bitLen = bytes.length * 8;
  // smallest multiple of 64 that fits len + 0x80 + 8-byte length (exact multiples get NO extra block)
  const withPad = new Uint8Array((((bytes.length + 9 + 63) >> 6) << 6));
  withPad.set(bytes);
  withPad[bytes.length] = 0x80;
  const dv = new DataView(withPad.buffer);
  dv.setUint32(withPad.length - 4, bitLen >>> 0, false);
  dv.setUint32(withPad.length - 8, Math.floor(bitLen / 4294967296), false);
  const w = new Uint32Array(64);
  const rotr = (x, n) => ((x >>> n) | (x << (32 - n))) >>> 0;
  for (let off = 0; off < withPad.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = (rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)) >>> 0;
      const s1 = (rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)) >>> 0;
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const t1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
  }
  return H;
}
const hex8 = (n) => (n >>> 0).toString(16).padStart(8, '0');

/** hex digest of bytes (Uint8Array|string). Pinned against node:crypto by the battery. */
export function sha256Hex(msg) {
  return sha256Bytes(msg).map((n) => (n >>> 0).toString(16).padStart(8, '0')).join('');
}

const B64ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** strict canonical base64 -> Uint8Array; returns null on any non-canonical input. The decode
 *  is accepted only when it re-encodes to the EXACT input (canonical padding, zeroed pad bits,
 *  standard alphabet): a malleable re-encoding of the same bytes is malformed, not a rehash miss. */
export function decodeB64Strict(s) {
  if (typeof s !== 'string' || s.length === 0 || s.length % 4 !== 0 || !RE.b64.test(s)) return null;
  const pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0;
  // '=' is legal only in the final `pad` positions; elsewhere it is malformed.
  for (let i = s.length - pad; i < s.length; i++) if (s[i] !== '=') return null;
  if (s.slice(0, s.length - pad).includes('=')) return null;
  const out = new Uint8Array((s.length / 4) * 3 - pad);
  let o = 0;
  for (let i = 0; i < s.length; i += 4) {
    let q = 0;
    for (let j = 0; j < 4; j++) {
      const ch = s[i + j];
      const v = ch === '=' ? 0 : B64ALPHABET.indexOf(ch);
      if (v < 0) return null;
      q = q * 64 + v;
    }
    const b0 = (q >> 16) & 0xff, b1 = (q >> 8) & 0xff, b2 = q & 0xff;
    if (o < out.length) out[o++] = b0;
    if (o < out.length) out[o++] = b1;
    if (o < out.length) out[o++] = b2;
  }
  if (o !== out.length) return null;
  return encodeB64(out) === s ? out : null;
}

/** bytes -> canonical base64 (pure, for the canonical re-encode rail). */
export function encodeB64(bytes) {
  const b = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
  let out = '';
  for (let i = 0; i < b.length; i += 3) {
    const n = (b[i] << 16) | ((b[i + 1] || 0) << 8) | (b[i + 2] || 0);
    out += B64ALPHABET[(n >> 18) & 63] + B64ALPHABET[(n >> 12) & 63];
    out += i + 1 < b.length ? B64ALPHABET[(n >> 6) & 63] : '=';
    out += i + 2 < b.length ? B64ALPHABET[n & 63] : '=';
  }
  return out;
}

/**
 * The poster-scheme fingerprint, LOCAL implementation (the poster tree's lib/sign.mjs:122-124 is
 * not importable here — council fold 2026-12-07). sha256 over the raw 32-byte pubkey, first 16
 * bytes hex. Pinned vector: PINNED_PUBKEY_HEX -> '0d40a055beabfbbcdb427a2c82cb34a2'.
 */
export function fingerprintPubkey(pubkeyHex) {
  if (typeof pubkeyHex !== 'string' || !RE.hex64.test(pubkeyHex)) return null;
  const raw = new Uint8Array(32);
  for (let i = 0; i < 32; i++) raw[i] = parseInt(pubkeyHex.substr(i * 2, 2), 16);
  return sha256Bytes(raw).map(hex8).join('').slice(0, 32);
}

const onlyKeys = (body, allowed) => Object.keys(body).every((k) => allowed.includes(k));

function validDisplay(display) {
  if (display === undefined) return true;
  if (display === null || typeof display !== 'object' || Array.isArray(display)) return false;
  const keys = Object.keys(display);
  if (keys.length === 0 || keys.length > 12) return false;
  return keys.every((k) => RE.displayKey.test(k) && typeof display[k] === 'string' && display[k].length > 0 && display[k].length <= 200);
}

/**
 * Validate a poster sign bundle (the frozen canonical payload + display + pins) and build the
 * CLI argv for the ceremony host. THIS is the pre-touch gate: the launcher hashes the received
 * bytes ITSELF and refuses on mismatch BEFORE any display-and-touch path (falsifier 1's pure half;
 * hwkey-sign.mjs re-runs the identical byte check sidecar-local before the single spawn).
 * opts: { pinnedFingerprint? } (a rehearsal pin may override the production pin — never a location).
 * Returns { sign:true, argv, timeoutMs, prod:false, ...carry } or { refusal }.
 */
export function validateSignBundle(body = {}, opts = {}) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return refusal('bad_json');
  const allowed = ['payload_b64', 'content_id', 'declared_digest', 'pubkey_hex', 'pinned_fingerprint', 'serial', 'display'];
  if (!onlyKeys(body, allowed)) return refusal('bad_json');
  if (typeof body.declared_digest !== 'string' || !RE.hex64.test(body.declared_digest)) return refusal('bad_digest');
  if (typeof body.pubkey_hex !== 'string' || !RE.hex64.test(body.pubkey_hex)) return refusal('bad_hex');
  if (typeof body.pinned_fingerprint !== 'string' || !RE.hex32.test(body.pinned_fingerprint)) return refusal('bad_fingerprint');
  if (typeof body.content_id !== 'string' || !RE.contentId.test(body.content_id)) return refusal('bad_content_id');
  if ('serial' in body && (typeof body.serial !== 'string' || !RE.serial.test(body.serial))) return refusal('bad_serial');
  if (!validDisplay(body.display)) return refusal('bad_display');
  const payload = decodeB64Strict(body.payload_b64);
  if (payload === null || payload.length === 0 || payload.length > SIGN_PAYLOAD_MAX_BYTES) return refusal('bad_payload');

  // THE rehash gate: hash the RECEIVED bytes with the launcher's own implementation and compare
  // against the declared digest. A lying sender hash dies HERE, before display, before touch.
  if (sha256Hex(payload) !== body.declared_digest) return refusal('rehash_mismatch');

  // THE local-fingerprint gate: derive the fingerprint from the bundle pubkey LOCALLY; it must
  // agree with the bundle's claimed pin AND with this launcher's own pin. Poster-scheme fidelity
  // is a cross-repo contract, not an import assumption.
  const pin = typeof opts.pinnedFingerprint === 'string' && RE.hex32.test(opts.pinnedFingerprint)
    ? opts.pinnedFingerprint : PINNED_FINGERPRINT;
  if (fingerprintPubkey(body.pubkey_hex) !== body.pinned_fingerprint) return refusal('fingerprint_mismatch');
  if (body.pinned_fingerprint !== pin) return refusal('fingerprint_mismatch');

  // argv carries ONLY public ceremony facts: the re-hashed digest (not the payload bytes, not the
  // display copy, never the PIN — I1/I5: no signing oracle, the closed set bounds this verb the
  // same way serials and routes are bounded).
  const argv = ['sign-9a', '--digest', body.declared_digest, '--pubkey-hex', body.pubkey_hex];
  if ('serial' in body) argv.push('--serial', body.serial);
  return {
    sign: true,
    argv,
    timeoutMs: 45000, // the touch lives here, on the key-host side (family precedent: provision 45s)
    prod: false,     // the sign ceremony WRITES nothing: no keys-dir, no prod gate (the touch IS the gate)
    payloadBytes: payload,
    content_id: body.content_id,
    declared_digest: body.declared_digest,
    pubkey_hex: body.pubkey_hex,
    pinned_fingerprint: pin,
    display: body.display,
  };
}

/**
 * The emitted provenance record. Exact shape ON PURPOSE (falsifier 3): this is the poster-publish
 * `sign` record; the sibling custody-ledger `sign-version` record (kind 'sign-version', ceremony
 * 'custody-ledger') carries version_id/pubkey_id and no content_id — the two ceremonies are
 * structurally distinct and neither subsumes the other. honesty is 'asserted', always (I2).
 * Throws on malformed material — a record is only ever born from validated bytes.
 */
export function signRecord({ content_id, digest, pubkey_hex, signature_hex, serial, at = Date.now() }) {
  if (typeof content_id !== 'string' || !RE.contentId.test(content_id)) throw new Error('signRecord: bad content_id');
  if (typeof digest !== 'string' || !RE.hex64.test(digest)) throw new Error('signRecord: bad digest');
  if (typeof pubkey_hex !== 'string' || !RE.hex64.test(pubkey_hex)) throw new Error('signRecord: bad pubkey_hex');
  if (typeof signature_hex !== 'string' || !RE.hex128.test(signature_hex)) throw new Error('signRecord: bad signature_hex');
  if (typeof serial !== 'string' || !RE.serial.test(serial)) throw new Error('signRecord: bad serial');
  const fingerprint = fingerprintPubkey(pubkey_hex);
  if (!fingerprint) throw new Error('signRecord: fingerprint derivation failed');
  return {
    kind: SIGN_RECORD_KIND,
    ceremony: SIGN_CEREMONY,
    at,
    content_id,
    digest,
    pubkey_hex,
    pubkey_fingerprint: fingerprint,
    signature_hex,
    serial,
    honesty: 'asserted',
  };
}
