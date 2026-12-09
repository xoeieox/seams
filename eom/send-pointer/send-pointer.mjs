// send-pointer.mjs - the deposit vehicle for Seams. Zero-dependency Node 18+ CLI (node:crypto Ed25519 only).
// Mirrors the node-one origin (eom/node-one/attributed-text/{keys.mjs,lib.mjs}) EXACTLY:
//   - canonicalization: recursive key-sort, no whitespace (keys.mjs canon / lib.mjs canonical);
//   - signature: Ed25519 over the canonical body MINUS sig, base64, key embedded in node_key;
//   - idempotence: payload hash = sha256 of the canonical body INCLUDING sig; replays ack the original receipt;
//   - closed kind gate {node-key, session-log} (text/page map to session-log at the gate);
//   - announce-first rule: a key must register (kind node-key) before its content deposit reads creator_verified true.
// Fail closed everywhere: a mismatch is an honest error, never a silent default, never a double-post.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// ---------- origin mirrors (keys.mjs) ----------
const KEY_PREFIX = 'key:ed25519:';
const NODE_KEY_ED25519_RE = /^key:ed25519:[A-Za-z0-9+/]{43}=$/;
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const PUB_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const PRIV_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

function canon(v) {
  return v === null || v === undefined || typeof v !== 'object' ? JSON.stringify(v ?? null)
    : Array.isArray(v) ? '[' + v.map(canon).join(',') + ']'
      : '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
}
function canonicalSigningBytes(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return Buffer.from('null', 'utf8');
  const { sig, ...rest } = body;
  return Buffer.from(canon(rest), 'utf8');
}
const sha = (s) => 'sha256:' + crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const shaHexOf = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubB64 = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');
  const privB64 = privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32).toString('base64');
  return { nodeKey: KEY_PREFIX + pubB64, pubB64, privB64 };
}
function pubKeyObjectFromNodeKey(nodeKey) {
  if (!NODE_KEY_ED25519_RE.test(String(nodeKey ?? ''))) return null;
  const raw = Buffer.from(String(nodeKey).slice(KEY_PREFIX.length), 'base64');
  if (raw.length !== 32) return null;
  try { return crypto.createPublicKey({ key: Buffer.concat([PUB_SPKI_PREFIX, raw]), format: 'der', type: 'spki' }); } catch { return null; }
}
function signBody(privB64, body) {
  if (typeof privB64 !== 'string' || !B64_RE.test(privB64)) throw new CliError('bad_key', 'private key must be base64 of a 32-byte ed25519 seed');
  const seed = Buffer.from(privB64, 'base64');
  if (seed.length !== 32) throw new CliError('bad_key', 'private key must be base64 of a 32-byte ed25519 seed');
  const key = crypto.createPrivateKey({ key: Buffer.concat([PRIV_PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  return crypto.sign(null, canonicalSigningBytes(body), key).toString('base64');
}
function verifyBodySig(nodeKey, body) {
  const key = pubKeyObjectFromNodeKey(nodeKey);
  if (!key) return false;
  const sig = body?.sig;
  if (typeof sig !== 'string' || !B64_RE.test(sig)) return false;
  let sigBuf; try { sigBuf = Buffer.from(sig, 'base64'); } catch { return false; }
  if (sigBuf.length !== 64) return false;
  try { return crypto.verify(null, canonicalSigningBytes(body), key, sigBuf); } catch { return false; }
}
const fingerprintOf = (nodeKey) =>
  NODE_KEY_ED25519_RE.test(String(nodeKey ?? '')) ? String(nodeKey).slice(KEY_PREFIX.length, KEY_PREFIX.length + 8) : null;
// The fingerprint is the first 8 base64 chars, which can contain '/' (~12% of keys). The origin names
// the key file <fingerprint>.ed25519.key verbatim, which would point at a nonexistent subdirectory and
// crash on such a key; this CLI sanitizes '/' -> '_' for the FILENAME only. The node_key and the
// printed fingerprint stay byte-exact; only the on-disk name differs, and only when it must.
const keyFileBase = (nodeKey) => (fingerprintOf(nodeKey) || 'anon').replace(/\//g, '_');

// Key-file format (keys.mjs writeKeyPairFile/readKeyPairFile): {v:1, node_key, priv_b64}, 0600, dir 0700.
function writeKeyPairFile(dir, pair) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, keyFileBase(pair.nodeKey) + '.ed25519.key');
  fs.writeFileSync(file, JSON.stringify({ v: 1, node_key: pair.nodeKey, priv_b64: pair.privB64 }) + '\n', { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
  return file;
}
function readKeyPairFile(file) {
  let raw; try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  if (!raw || raw.v !== 1 || !NODE_KEY_ED25519_RE.test(String(raw.node_key ?? '')) || typeof raw.priv_b64 !== 'string') return null;
  const pubB64 = String(raw.node_key).slice(KEY_PREFIX.length);
  try {
    const key = crypto.createPrivateKey({ key: Buffer.concat([PRIV_PKCS8_PREFIX, Buffer.from(raw.priv_b64, 'base64')]), format: 'der', type: 'pkcs8' });
    const pub = crypto.createPublicKey(key).export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');
    if (pub !== pubB64) return null;
  } catch { return null; }
  return { nodeKey: raw.node_key, pubB64, privB64: raw.priv_b64 };
}

// ---------- origin mirrors (lib.mjs gate) ----------
const MAX_TEXT = 8000;
const MAX_NAME = 40;
const GATE_KINDS = ['node-key', 'session-log'];
const KIND_MAP = { text: 'session-log', page: 'session-log' };
const HEADERISH = /^(kind_?headers|headers|content[-_]type)$/i;
const ORIGIN_SET = new Set(['authored', 'assisted', 'played']);
const NODE_KEY_RE = /^key:[a-z0-9][a-z0-9._-]{1,62}[a-z0-9]$/i;
const nodeKeyOk = (k) => NODE_KEY_RE.test(k) || NODE_KEY_ED25519_RE.test(k);
const BAD_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f---]/g;
const normName = (s) => String(s ?? '').normalize('NFKC').replace(BAD_CHARS, '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);
const cleanText = (s) => String(s ?? '').normalize('NFC').replace(/\r\n?/g, '\n').replace(BAD_CHARS, '');
function mapKind(kind, body = {}) {
  if (kind == null && (body.text != null || body.content_b64 != null)) return 'session-log';
  if (typeof kind !== 'string') return null;
  const k = kind.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(body, 'headers') || HEADERISH.test(k)) return null;
  if (KIND_MAP[k]) return KIND_MAP[k];
  return GATE_KINDS.includes(k) ? k : null;
}

class CliError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

// Local mirror of Store.ingest's pre-signature gate. Throws with the server's own codes so a
// refusal is honest and identical to what the origin would say. Does NOT check sig (separate) or
// the squat guard (needs store state). Fail closed: nothing defaults, nothing is invented.
function mirrorGate(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new CliError('bad_json', 'A request is a JSON object.');
  if (body.op !== 'emit') throw new CliError('unknown_op', `op must be "emit", got ${JSON.stringify(body.op ?? null)}.`);
  const nodeKey = typeof body.node_key === 'string' ? body.node_key.trim() : '';
  if (!nodeKeyOk(nodeKey)) throw new CliError('bad_node_key', 'node_key must look like key:<ref> or key:ed25519:<base64 public key>.');
  const kind = mapKind(body.kind ?? null, body);
  if (!kind) throw new CliError('unknown_kind', `kind gate closed: accept {${GATE_KINDS.join(', ')}} (text/page map to session-log).`);
  const derivation = body.derivation ?? 'original';
  if (derivation !== 'original') throw new CliError('consent_gate_unbuilt', 'fork/remix emit is refused on this node until the consent layer exists - fail closed.');
  if (Array.isArray(body.parents) && body.parents.length) throw new CliError('parents_on_original', 'an original has no parents; fork/remix is refused here (consent_gate_unbuilt).');
  const origin = body.provenance?.origin ?? 'authored';
  if (!ORIGIN_SET.has(origin)) throw new CliError('bad_origin', 'provenance.origin must be one of authored|assisted|played.');
  let text;
  if (body.content_b64 != null) {
    if (typeof body.content_b64 !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(body.content_b64)) throw new CliError('bad_content', 'content_b64 is not valid base64.');
    text = cleanText(Buffer.from(body.content_b64, 'base64').toString('utf8'));
  } else if (body.text != null) text = cleanText(body.text);
  else throw new CliError('bad_request', 'need text or content_b64.');
  if (!text.trim()) throw new CliError('empty', 'The text cannot be empty.');
  if (text.length > MAX_TEXT) throw new CliError('too_long', `Keep it under ${MAX_TEXT} characters.`);
  return { kind, text };
}

// ---------- HTTP (built-in fetch; single attempt, no retry) ----------
async function httpJson(url, { method = 'GET', body, timeoutMs = 20000 } = {}) {
  const init = { method, headers: {}, signal: AbortSignal.timeout(timeoutMs) };
  if (body !== undefined) { init.headers['content-type'] = 'application/json'; init.body = typeof body === 'string' ? body : JSON.stringify(body); }
  let res;
  try { res = await fetch(url, init); }
  catch (e) { throw new CliError('network', `${method} ${url} failed: ${e && e.message ? e.message : e} (no retry - a deposit is posted once).`); }
  const raw = await res.text();
  let parsed; try { parsed = raw ? JSON.parse(raw) : {}; } catch { parsed = { error: 'bad_response', message: raw.slice(0, 200) }; }
  return { status: res.status, ok: res.ok, parsed, raw };
}

// ---------- subcommands ----------
function cmdKeygen(opts) {
  const dir = opts.dir || path.join(os.homedir(), '.seams', 'keys');
  const pair = generateKeyPair();
  const file = path.join(dir, keyFileBase(pair.nodeKey) + '.ed25519.key');
  if (fs.existsSync(file) && !opts.force) throw new CliError('key_exists', `key file already exists: ${file} (use --force to mint over it).`);
  const written = writeKeyPairFile(dir, pair);
  out({
    ok: true, node_key: pair.nodeKey, fingerprint: fingerprintOf(pair.nodeKey),
    key_file: written, key_file_mode: '0600', dir,
    note: 'private seed lives only in the key file (0600); it is never printed.',
  });
}

function loadPair(opts) {
  if (!opts.key) throw new CliError('bad_request', '--key <file> is required (a keygen key file).');
  const pair = readKeyPairFile(opts.key);
  if (!pair) throw new CliError('bad_key', `key file is not a valid send-pointer key: ${opts.key}`);
  return pair;
}

function buildBody(opts, pair) {
  const kind = opts.kind || 'session-log';
  const body = { op: 'emit', kind, node_key: pair.nodeKey };
  if (opts.name != null) body.name = String(opts.name);
  if (opts.bodyFile) Object.assign(body, JSON.parse(fs.readFileSync(opts.bodyFile, 'utf8')));
  if (opts.text != null) body.text = String(opts.text);
  else if (opts.textFile != null) body.text = fs.readFileSync(opts.textFile, 'utf8');
  if (opts.parents != null) body.parents = String(opts.parents).split(',').map((s) => s.trim()).filter(Boolean);
  if (opts.derivation != null) body.derivation = String(opts.derivation);
  body.provenance = { origin: opts.origin || 'authored' };
  if (opts.id != null) body.id = String(opts.id);
  if (!opts.noTs) body.ts = opts.ts || new Date().toISOString();
  // strip any accidental sig from a --body-file overlay; compose signs fresh.
  delete body.sig;
  return body;
}

function cmdCompose(opts) {
  const pair = loadPair(opts);
  const body = buildBody(opts, pair);
  const gate = mirrorGate(body);            // fail closed before anything is printed or written
  body.sig = signBody(pair.privB64, body);  // sign the canonical bytes minus sig
  const signingBytes = canonicalSigningBytes(body);
  const payloadHash = sha(canon(body));     // idempotence key: canonical body INCLUDING sig
  const info = {
    ok: true, node_key: pair.nodeKey, fingerprint: fingerprintOf(pair.nodeKey),
    kind: gate.kind, derivation: body.derivation ?? 'original',
    signing_bytes_sha256: 'sha256:' + shaHexOf(signingBytes),
    payload_hash: payloadHash, sig: body.sig,
    sig_bytes_b64: signingBytes.toString('base64'),
  };
  if (opts.dryRun) {
    out({ ...info, canonical_signing_bytes: signingBytes.toString('utf8'), network: false, note: 'dry-run: nothing was posted.' });
    return;
  }
  const outFile = opts.out;
  if (!outFile) throw new CliError('bad_request', '--out <file> is required to write the deposit (or use --dry-run).');
  fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(body, null, 2) + '\n', { mode: 0o600 });
  out({ ...info, deposit_file: outFile, network: false, note: 'deposit written; emit it with `send-pointer emit`.' });
}

function buildAnnounce(deposit, pair) {
  const body = { op: 'emit', kind: 'node-key', node_key: pair.nodeKey };
  const prov = { origin: 'authored' };
  const who = deposit.name != null ? normName(deposit.name) : '';
  if (who) prov.attributed_to = { name: who };
  body.provenance = prov;
  body.ts = new Date().toISOString();
  body.sig = signBody(pair.privB64, body);
  return body;
}

async function cmdEmit(opts) {
  const pair = loadPair(opts);
  if (!opts.deposit) throw new CliError('bad_request', '--deposit <file> is required.');
  let deposit; try { deposit = JSON.parse(fs.readFileSync(opts.deposit, 'utf8')); }
  catch (e) { throw new CliError('bad_json', `cannot read deposit file ${opts.deposit}: ${e.message}`); }
  if (!deposit || typeof deposit !== 'object') throw new CliError('bad_json', 'deposit file is not a JSON object.');
  if (deposit.node_key !== pair.nodeKey) throw new CliError('key_mismatch', 'deposit node_key does not match the --key file; refusing to post under the wrong identity.');
  // Mirror the origin's sig gate exactly: absent sig is signature_required, a present-but-bad sig is bad_signature.
  if (deposit.sig === undefined || deposit.sig === null) throw new CliError('signature_required', 'a deposit comes from a key: sign the body (sig). Nothing was posted. (compose signs; this file was hand-edited or unsigned.)');
  if (!verifyBodySig(pair.nodeKey, deposit)) throw new CliError('bad_signature', 'deposit sig does not verify over the canonical body minus sig; refusing to post (the origin would refuse too).');
  mirrorGate(deposit); // local fail-closed mirror; the origin re-checks at the gate.
  const payloadHash = sha(canon(deposit));
  const origin = (opts.origin || 'https://seams.fyi').replace(/\/+$/, '');
  const route = opts.path || '/api/ingest';
  const url = origin + route;

  // announce-first rule: a key must register before its content deposit reads creator_verified true.
  // The registration check is a free GET; the announce is a single intentional POST (not a retry).
  let announceReceipt = null;
  if (!opts.noAnnounce) {
    const dep = await httpJson(origin + '/api/deposits?node_key=' + encodeURIComponent(pair.nodeKey));
    if (!dep.ok) throw new CliError('register_check_failed', `GET /api/deposits failed (${dep.status}): ${dep.parsed.message || dep.raw.slice(0, 200)}`);
    if (dep.parsed.registered === false) {
      const announce = buildAnnounce(deposit, pair);
      const ar = await httpJson(url, { method: 'POST', body: announce });
      if (!ar.ok || ar.parsed.ok !== true || ar.parsed.status !== 'deposited') throw new CliError('announce_refused', `announce refused (${ar.status}): ${ar.parsed.error || ''} ${ar.parsed.message || ar.raw.slice(0, 200)}`);
      announceReceipt = ar.parsed;
    }
  }

  // the deposit: ONE post, no auto-retry (a retry could double-post).
  const res = await httpJson(url, { method: 'POST', body: deposit });
  if (!res.ok || res.parsed.ok !== true) throw new CliError('emit_refused', `emit refused (${res.status}): ${res.parsed.error || ''} ${res.parsed.message || res.raw.slice(0, 200)}`);
  if (res.parsed.status !== 'deposited') throw new CliError('bad_response', `emit returned status ${JSON.stringify(res.parsed.status)}; expected "deposited".`);
  if (res.parsed.payload_hash !== payloadHash) throw new CliError('bad_response', `emit payload_hash ${res.parsed.payload_hash} != local ${payloadHash}; the origin canonicalized differently - fail closed.`);
  const receipt = res.parsed;
  const link = origin + '/#/d/' + encodeURIComponent(pair.nodeKey);
  const receiptFile = opts.deposit + '.receipt.json';
  fs.writeFileSync(receiptFile, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
  out({
    ok: true, posted_once: true, duplicate: receipt.duplicate === true,
    announce: announceReceipt, receipt, link, payload_hash: payloadHash,
    receipt_file: receiptFile,
    note: receipt.duplicate === true
      ? 'replay: the origin acked the ORIGINAL receipt (idempotence keyed on payload hash); nothing grew.'
      : 'deposited; the receipt is saved next to the deposit file for `verify`.',
  });
}

async function cmdVerify(opts) {
  let key = opts.nodeKey || opts['node-key'] || opts.node_key;
  let deposit = null, receipt = null;
  if (opts.deposit) { deposit = JSON.parse(fs.readFileSync(opts.deposit, 'utf8')); key = key || deposit.node_key; }
  if (opts.receipt) { receipt = JSON.parse(fs.readFileSync(opts.receipt, 'utf8')); }
  if (!key) throw new CliError('bad_request', '--node-key <key> (or --deposit/--receipt carrying one) is required.');
  const origin = (opts.origin || 'https://seams.fyi').replace(/\/+$/, '');
  const res = await httpJson(origin + '/api/deposits?node_key=' + encodeURIComponent(key));
  if (!res.ok) throw new CliError('verify_failed', `GET /api/deposits failed (${res.status}): ${res.parsed.error || ''} ${res.parsed.message || res.raw.slice(0, 200)}`);
  const dep = res.parsed;
  const entries = Array.isArray(dep.entries) ? dep.entries : [];
  let wantPayload = opts.payloadHash || opts['payload-hash'] || receipt?.payload_hash || null;
  let wantContent = opts.contentHash || opts['content-hash'] || receipt?.content_hash || null;
  if (deposit && !wantPayload) wantPayload = sha(canon(deposit));
  let found = null;
  if (wantPayload) found = entries.find((e) => e.provenance && e.provenance.payload_hash === wantPayload) || null;
  else if (wantContent) found = entries.find((e) => e.content_hash === wantContent) || null;
  const summary = found ? {
    v: found.v, ts: found.ts, kind: found.kind, content_hash: found.content_hash,
    deposit_hash: found.deposit_hash, creator_verified: found.creator_verified,
    payload_hash: found.provenance?.payload_hash ?? null, text_preview: String(found.text || '').slice(0, 80),
  } : null;
  const confirmed = (wantPayload || wantContent) ? !!found : true;
  out({
    ok: confirmed, node_key: key, registered: dep.registered === true, count: dep.count,
    wire: dep.wire, format: dep.format,
    checked: { payload_hash: wantPayload, content_hash: wantContent },
    found: summary,
    entries: entries.map((e) => ({ v: e.v, ts: e.ts, kind: e.kind, content_hash: e.content_hash, creator_verified: e.creator_verified })),
    note: confirmed
      ? (found ? 'deposit confirmed in the origin log.' : 'no specific deposit was checked; listing what this key holds.')
      : 'NOT FOUND: the origin log holds no entry matching the checked hash.',
  });
  if (!confirmed) process.exitCode = 2;
}

// ---------- arg parsing + dispatch ----------
function parseArgs(argv) {
  const opts = {}; const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) { opts[camel(a.slice(2, eq))] = a.slice(eq + 1); continue; }
      const name = camel(a.slice(2));
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) { opts[name] = true; }
      else { opts[name] = next; i++; }
    } else pos.push(a);
  }
  return { opts, pos };
}
const camel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
const out = (o) => process.stdout.write(JSON.stringify(o, null, 2) + '\n');

const USAGE = `send-pointer - the deposit vehicle for Seams (zero-dependency Node 18+ CLI)

  keygen  [--dir DIR] [--force]                 mint an Ed25519 node key; write <fp>.ed25519.key (0600); print the public ref
  compose --key F (--text T | --text-file F | --body-file F)
          [--name N] [--kind K] [--parents a,b] [--derivation D] [--origin O]
          [--id ID] [--ts ISO] [--no-ts] [--out FILE] [--dry-run]
                                                build + sign the canonical deposit JSON; --dry-run prints canonical bytes + sha256 + sig, no network
  emit    --key F --deposit F [--origin URL] [--path /api/ingest] [--no-announce]
                                                POST once (announce-first if the key is unregistered); print receipt + #/d/ link
  verify  [--node-key K | --deposit F | --receipt F] [--payload-hash H] [--content-hash H] [--origin URL]
                                                GET /api/deposits and confirm our deposit

origin default: https://seams.fyi   write route default: /api/ingest (the origin's real write path; op:"emit" rides in the body)
`;

async function main() {
  const { opts, pos } = parseArgs(process.argv.slice(2));
  const cmd = pos[0];
  try {
    if (cmd === 'keygen') return cmdKeygen(opts);
    if (cmd === 'compose') return cmdCompose(opts);
    if (cmd === 'emit') return await cmdEmit(opts);
    if (cmd === 'verify') return await cmdVerify(opts);
    if (cmd === 'help' || cmd === '--help' || cmd === '-h' || !cmd) { process.stdout.write(USAGE); return; }
    throw new CliError('unknown_command', `unknown command ${JSON.stringify(cmd)}. Try \`send-pointer help\`.`);
  } catch (e) {
    if (e instanceof CliError) { process.stderr.write(`error: ${e.code}: ${e.message}\n`); process.exitCode = 1; }
    else { process.stderr.write(`error: ${e && e.message ? e.message : e}\n`); process.exitCode = 1; }
  }
}

// Run main() only when executed directly, so the test suite can import the functions.
import { pathToFileURL } from 'node:url';
const isDirect = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirect) main();

export {
  canon, canonicalSigningBytes, sha, shaHexOf, generateKeyPair, pubKeyObjectFromNodeKey,
  signBody, verifyBodySig, fingerprintOf, keyFileBase, writeKeyPairFile, readKeyPairFile,
  mapKind, mirrorGate, nodeKeyOk, normName, cleanText, buildBody, buildAnnounce,
  CliError, MAX_TEXT, MAX_NAME, GATE_KINDS, KEY_PREFIX, NODE_KEY_ED25519_RE,
};
