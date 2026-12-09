// Signed proof-of-intent (Erah's law, 2026-12-06): every REAL publish is signed
// Ed25519 with Erah's key at the confirm stage - the signature IS consent to the
// underlying act. The signed payload is the canonical publish payload: content_id,
// file, title, targets, consent, timestamp, and the sha256 of every venue's exact
// rendered text (so the signature binds what each platform would receive).
//
// Signature tier metadata (carried in the deposit row): hardware-key | launcher |
// pin | agent-affirmed. A dry run signs with a throwaway test key and must carry
// tier "agent-affirmed" + dry_run markers - it is rehearsal evidence, never consent.
//
// LIVE tiers (hardening A2, Erah-law compliance 2026-12-06): only operator-held
// tiers hardware-key|launcher|pin may sign a live publish, and the key must come
// from a non-agent-controllable source (env FILE ONLY - ambient SEAMS_SIGNING_KEY_PEM
// is refused, hardening B3). agent-affirmed is DRY-RUN ONLY.
//
// Live publish without a usable signing key => fail closed (no unsigned publish path).
// verifySignature is format-gated (A5): malformed hex/length yields false, never a throw.

import { generateKeyPairSync, sign as csign, verify as cverify, createPublicKey, createHash, randomBytes } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";

export const TIERS = ["hardware-key", "launcher", "pin", "agent-affirmed"];

/** Deterministic JSON stringify (recursively sorted keys). */
export function canonicalStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(",")}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(",")}}`;
}

/** The canonical payload bound by the signature. */
export function buildSignPayload({ contentId, file, title, targets, confirmPrefix, rendered, ts, toolVersion, dryRun }) {
  const venues = {};
  for (const t of targets) {
    if (typeof rendered[t] === "string") venues[t] = sha256hex(rendered[t]);
  }
  return canonicalStringify({
    v: 1,
    action: "seams-publish-intent",
    alg: "ed25519",
    content_id: contentId,
    file,
    title,
    targets: [...targets].sort(),
    venues,
    consent: { confirm_prefix: confirmPrefix },
    ts,
    tool_version: toolVersion,
    dry_run: !!dryRun,
  });
}

export function sha256hex(buf_or_str) {
  return createHash("sha256").update(buf_or_str).digest("hex");
}

/** Load an Ed25519 private key from PEM (env SEAMS_SIGNING_KEY_FILE / SEAMS_SIGNING_KEY_PEM). */
export function loadPrivateKey({ keyPem, keyFile }) {
  let pem = keyPem;
  if (!pem && keyFile) {
    if (!existsSync(keyFile)) throw new Error(`signing: key file not found: ${keyFile}`);
    pem = readFileSync(keyFile, "utf8");
  }
  if (!pem) throw new Error("signing: no Ed25519 key provided (set SEAMS_SIGNING_KEY_FILE or SEAMS_SIGNING_KEY_PEM). Live publish without a signature is refused - fail closed.");
  return createPrivateKeyFromPem(pem);
}

import { createPrivateKey } from "node:crypto";
function createPrivateKeyFromPem(pem) {
  const k = createPrivateKey({ key: pem, format: "pem" });
  if (k.asymmetricKeyType !== "ed25519") throw new Error(`signing: key is ${k.asymmetricKeyType}, expected ed25519`);
  return k;
}

/** raw 32-byte hex public key from a KeyObject (PEM SPKI DER = 44 bytes, raw = last 32). */
export function pubKeyHex(privateKeyObj) {
  const der = createPublicKey(privateKeyObj).export({ format: "der", type: "spki" });
  return subarrayHex(der);
}

function subarrayHex(buf) {
  return Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength).subarray(-32).toString("hex");
}

/** Throwaway test key for dry runs (never used for live signing). */
export function generateTestKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { privateKey, publicKey, pubHex: subarrayHex(publicKey.export({ format: "der", type: "spki" })) };
}

export function signPayload(privateKeyObj, payloadStr) {
  const sig = csign(null, Buffer.from(payloadStr, "utf8"), privateKeyObj);
  return sig.toString("hex");
}

/** A5 format gate: verifySignature must be an ALWAYS-BOOLEAN predicate. Malformed
 *  hex/length (odd nibbles, garbage chars, wrong sizes) yields false - never a
 *  throw, never a silent-truncation true. Non-boolean outcomes => false. */
const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;
const HEX_PUB = /^[0-9a-f]{64}$/;
export function isWellFormedSignatureMaterial(pubHex, sigHex) {
  return typeof pubHex === "string" && typeof sigHex === "string" && HEX_PUB.test(pubHex) && HEX128.test(sigHex);
}
export function verifySignature(pubHex, payloadStr, sigHex) {
  if (!isWellFormedSignatureMaterial(pubHex, sigHex)) return false;
  try {
    const spki = Buffer.concat([
      Buffer.from("302a300506032b6570032100", "hex"), // Ed25519 SPKI prefix
      Buffer.from(pubHex, "hex"),
    ]);
    const pub = createPublicKey({ key: spki, format: "der", type: "spki" });
    const ok = cverify(null, Buffer.from(payloadStr, "utf8"), pub, Buffer.from(sigHex, "hex"));
    return ok === true;
  } catch {
    return false;
  }
}

// ---- THE DIGEST-VERIFY SEAM (seams-poster-two-phase-confirm-v0) ----
// zephyr sign-9a (the launcher's hardware ceremony) signs the RAW 32 DIGEST BYTES - sha256 of the
// frozen canonical payload - NOT the payload string. verifySignature above verifies over the
// payload STRING, so it REFUSES the genuine ceremony signature. The two-phase leg therefore must
// honor the digest path: verify the signature over the raw digest bytes. B3 holds - this reuses
// verifySignature's SPKI construction + the same cverify primitive (zero new crypto); the only
// difference is the message bytes (the digest instead of the payload string).

/** The digest the hardware ceremony signs: sha256 of the frozen canonical payload string, as
 *  64-hex (= the raw 32 bytes zephyr sign-9a signs at physical touch). */
export function digestOfPayload(payloadStr) {
  return sha256hex(payloadStr);
}

const HEX64Digest = /^[0-9a-f]{64}$/;
/** A5 format gate companion for the digest path: digest must be exactly 64-hex (32 raw bytes). */
export function isWellFormedDigestMaterial(pubHex, digestHex, sigHex) {
  return typeof pubHex === "string" && typeof digestHex === "string" && typeof sigHex === "string"
    && HEX_PUB.test(pubHex) && HEX64Digest.test(digestHex) && HEX128.test(sigHex);
}

/** ALWAYS-BOOLEAN verify over the RAW 32 DIGEST BYTES (the bytes zephyr sign-9a signs). A5 format
 *  gate: malformed hex/length yields false - never a throw, never a silent-truncation true. This
 *  is the digest path the two-phase confirm honors; verifySignature (payload string) is NOT the
 *  only path - a genuine hardware signature verifies HERE and FAILS verifySignature over the
 *  payload string, and that divergence is exactly the seam this function honors. */
export function verifySignatureDigest(pubHex, digestHex, sigHex) {
  if (!isWellFormedDigestMaterial(pubHex, digestHex, sigHex)) return false;
  try {
    const spki = Buffer.concat([
      Buffer.from("302a300506032b6570032100", "hex"), // Ed25519 SPKI prefix
      Buffer.from(pubHex, "hex"),
    ]);
    const pub = createPublicKey({ key: spki, format: "der", type: "spki" });
    const ok = cverify(null, Buffer.from(digestHex, "hex"), pub, Buffer.from(sigHex, "hex"));
    return ok === true;
  } catch {
    return false;
  }
}

/** Fingerprint of a pubkey hex (first 16 bytes shown) for allowlists/logs. */
export function fingerprintPubkey(pubHex) {
  if (!HEX_PUB.test(pubHex)) return null;
  return sha256hex(Buffer.from(pubHex, "hex")).slice(0, 32);
}

// LIVE tiers = operator-held only (A2). agent-affirmed is DRY-RUN ONLY: the old
// SEAMS_LIVE_ALLOW_AGENT_AFFIRMED=1 self-consent channel is REMOVED (dead env),
// and validateTier rejects it on live regardless of any environment flag.
export const LIVE_TIERS = ["hardware-key", "launcher", "pin"];
export function validateTier(tier, { dryRun }) {
  if (!TIERS.includes(tier)) {
    throw new Error(`signing: signature_tier must be one of ${TIERS.join("|")}, got ${JSON.stringify(tier)}`);
  }
  if (dryRun && tier !== "agent-affirmed") {
    throw new Error("signing: dry runs sign with a throwaway test key and must use tier \"agent-affirmed\" (hardware-key|launcher|pin are operator-held tiers, never simulable)");
  }
  if (!dryRun && tier === "agent-affirmed") {
    throw new Error("signing: tier agent-affirmed is refused for live publishes (A2, Erah-law compliance): agent-affirmed is a consent tier - the agent signing its own live act is self-consent. Live tiers: hardware-key|launcher|pin with a non-agent-controllable key source.");
  }
  return tier;
}

export { randomBytes };
