// seams-poster-two-phase-confirm-v0 - RED-FIRST unit battery (P1 two-phase confirm + P2 pin).
//
// The load-bearing observable is THE DIGEST-VERIFY SEAM: zephyr sign-9a signs the RAW 32 DIGEST
// BYTES (sha256 of the frozen canonical payload), NOT the payload string. The poster's
// verifySignature(pubHex, payloadStr, sigHex) verifies over the payload STRING, so it REFUSES the
// genuine ceremony signature. The two-phase leg MUST honor the digest path - verify the signature
// over the raw digest bytes - or the poster's own verify-before-fire would refuse the genuine
// hardware signature. These rows prove: a genuine-style hardware signature (Ed25519 over the raw
// 32-byte digest) PASSES the poster's verify-before-fire on the digest path, and the payload-string
// path is NOT the only path.
//
// No physical key: every ceremony row drives a synthesized Ed25519 keypair (the family fakepy-shim
// doctrine - the real key is Erah's touch ceremony, owned jointly with the launcher sibling spec).
// The digest path matches the ceremony's semantics exactly (signature over raw 32 digest bytes).
//
// Integration rows drive cmdStageConfirm + cmdPublish through an isolated state root + test config
// (_setTestHooks), so they never touch the shared rehearsal state.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { sign as csign } from "node:crypto";
import { resolve } from "node:path";

// ---- existing exports (static; these must stay green throughout) ----
import {
  verifySignature, fingerprintPubkey, buildSignPayload, sha256hex,
  generateTestKeyPair, signPayload, validateTier, LIVE_TIERS, TIERS,
} from "../lib/sign.mjs";
import { Ledger, validateRow } from "../lib/ledger.mjs";
import { loadConfig, BASE_DIR } from "../lib/config.mjs";
import { cmdPublish, cmdStage, liveGate, consentGate } from "../poster.mjs";

// ---- new exports (dynamic; undefined pre-implementation => each row fails individually) ----
const signMod = await import("../lib/sign.mjs");
const posterMod = await import("../poster.mjs");
const { verifySignatureDigest, digestOfPayload } = signMod;
const { cmdStageConfirm, verifyLauncherBundle, _setTestHooks, _resetTestHooks } = posterMod;

// ---------- fixtures ----------
const FIXTURE_POST = "posts/2026-12-09-two-phase-fixture.md";
const FIXTURE_BODY = `
A dedicated fixture post for the two-phase-confirm battery. It is never fired live by the
acceptance ceremony; it exists so the freeze/verify/refusal rows have a real canonical file to
bind. The copy is deliberately free of the banned-words seed so the lint hook stays warn-only.
`;
const FIXTURE_FRONTMATTER = `---
title: Two-phase confirm fixture (battery only, never the acceptance post)
date: 2026-12-09
slug: two-phase-fixture
tags: [fixtures, two-phase-confirm]
short: >-
  Battery fixture for the poster two-phase-confirm leg. Freeze, handoff bundle, digest-verify,
  refusal rows - all proven here without a physical key.
canonical_url: https://REPLACE_ME.example/seams/canonical/2026-12-09-two-phase-fixture.md
canonical_kind: room
subreddit: r/REPLACE_ME
---
`;

function writeFixturePost() {
  const abs = resolve(BASE_DIR, FIXTURE_POST);
  mkdirSync(resolve(BASE_DIR, "posts"), { recursive: true });
  writeFileSync(abs, `${FIXTURE_FRONTMATTER}\n${FIXTURE_BODY}`);
  return abs;
}
function removeFixturePost() {
  const abs = resolve(BASE_DIR, FIXTURE_POST);
  if (existsSync(abs)) rmSync(abs, { force: true });
}

/**
 * A consistent genuine case: a synthesized Ed25519 keypair standing in for the hardware key, a
 * frozen canonical payload, THE GENUINE CEREMONY SIGNATURE (Ed25519 over the raw 32 digest bytes),
 * the poster-shaped accept fields, a test config pinning the synthesized fingerprint, and a staged
 * manifest. Everything a verify-before-fire pass needs.
 */
function makeGenuineCase() {
  const kp = generateTestKeyPair(); // { privateKey, publicKey, pubHex }
  const testFp = fingerprintPubkey(kp.pubHex);
  const contentId = sha256hex(`two-phase-fixture-${kp.pubHex}`); // unique, 64-hex
  const rendered = { reddit: "# T\n\nbody\n", fediverse: "body\n\nhttps://x", nostr: "T\n\nbody" };
  const targets = ["reddit", "fediverse", "nostr"];
  const confirmPrefix = contentId.slice(0, 12);
  const payload = buildSignPayload({
    contentId, file: FIXTURE_POST, title: "T", targets, confirmPrefix, rendered,
    ts: "2026-12-09T00:00:00Z", toolVersion: "0.1.0", dryRun: false,
  });
  const digest = sha256hex(payload); // raw 32 digest bytes, hex
  // THE GENUINE CEREMONY SIGNATURE: Ed25519 over the RAW 32 DIGEST BYTES (zephyr sign-9a semantics).
  const sig = csign(null, Buffer.from(digest, "hex"), kp.privateKey).toString("hex");
  const payload_b64 = Buffer.from(payload, "utf8").toString("base64");
  const rendered_sha256 = Object.fromEntries(targets.map((t) => [t, sha256hex(rendered[t])]));
  const frozen = {
    v: 1, file: FIXTURE_POST, content_id: contentId, sha256: contentId, digest, payload, payload_b64,
    targets, rendered_sha256, confirm_prefix: confirmPrefix, ts: "2026-12-09T00:00:00Z",
    tool_version: "0.1.0", pubkey_hex: kp.pubHex, pinned_fingerprint: testFp, serial: "28604731",
    bundle: {
      payload_b64, content_id: contentId, declared_digest: digest, pubkey_hex: kp.pubHex,
      pinned_fingerprint: testFp, serial: "28604731",
      display: { content_id: contentId.slice(0, 12), digest: digest.slice(0, 12), fingerprint: testFp },
    },
  };
  const accept = {
    signature: sig, signature_pubkey: kp.pubHex, signature_alg: "ed25519",
    signature_tier: "hardware-key", key_source: "launcher-touch", key_pubkey_fingerprint: testFp,
  };
  const config = {
    ...loadConfig(), live_enabled: true, signer_pubkey_fingerprints: [testFp],
    hardware_signer_pubkey_hex: kp.pubHex, hardware_signer_serial: "28604731", banned_words: [],
  };
  const staged = { file: FIXTURE_POST, sha256: contentId, ts: "2026-12-09T00:00:00Z", targets, rendered_sha256 };
  return { kp, testFp, contentId, rendered, targets, confirmPrefix, payload, digest, sig, payload_b64, rendered_sha256, frozen, accept, config, staged };
}

function tempLedger() {
  const dir = mkdtempSync(`${tmpdir()}/seams-2pc-`);
  return { dir, path: `${dir}/ledger.jsonl`, ledger: new Ledger(`${dir}/ledger.jsonl`) };
}
function refusalRows(ledger) { return ledger.rows().filter((r) => r.type === "refusal"); }

/**
 * LOCAL ORACLE for the launcher's validateSignBundle contract (eom/launcher/hwkey-sign-core.mjs on
 * the sibling branch - not importable from this stacked base, so the contract is re-implemented
 * here as a falsifier). Returns null when the bundle is accepted, else the refusal name.
 */
function launcherBundleOracle(bundle) {
  const RE = {
    hex64: /^[0-9a-f]{64}$/, hex32: /^[0-9a-f]{32}$/,
    serial: /^[0-9]{4,12}$/, contentId: /^[A-Za-z0-9][A-Za-z0-9.:_\-]{0,127}$/,
    b64: /^[A-Za-z0-9+/]+={0,2}$/, displayKey: /^[A-Za-z0-9_\-]{1,32}$/,
  };
  if (bundle === null || typeof bundle !== "object" || Array.isArray(bundle)) return "bad_json";
  const allowed = ["payload_b64", "content_id", "declared_digest", "pubkey_hex", "pinned_fingerprint", "serial", "display"];
  if (!Object.keys(bundle).every((k) => allowed.includes(k))) return "bad_json";
  if (typeof bundle.declared_digest !== "string" || !RE.hex64.test(bundle.declared_digest)) return "bad_digest";
  if (typeof bundle.pubkey_hex !== "string" || !RE.hex64.test(bundle.pubkey_hex)) return "bad_hex";
  if (typeof bundle.pinned_fingerprint !== "string" || !RE.hex32.test(bundle.pinned_fingerprint)) return "bad_fingerprint";
  if (typeof bundle.content_id !== "string" || !RE.contentId.test(bundle.content_id)) return "bad_content_id";
  if ("serial" in bundle && (typeof bundle.serial !== "string" || !RE.serial.test(bundle.serial))) return "bad_serial";
  if (bundle.display !== undefined) {
    const d = bundle.display;
    if (d === null || typeof d !== "object" || Array.isArray(d)) return "bad_display";
    const keys = Object.keys(d);
    if (keys.length === 0 || keys.length > 12) return "bad_display";
    if (!keys.every((k) => RE.displayKey.test(k) && typeof d[k] === "string" && d[k].length > 0 && d[k].length <= 200)) return "bad_display";
  }
  if (typeof bundle.payload_b64 !== "string" || bundle.payload_b64.length === 0 || bundle.payload_b64.length % 4 !== 0 || !RE.b64.test(bundle.payload_b64)) return "bad_payload";
  let decoded;
  try { decoded = Buffer.from(bundle.payload_b64, "base64"); } catch { return "bad_payload"; }
  if (decoded.length === 0 || decoded.length > 64 * 1024) return "bad_payload";
  if (decoded.toString("base64") !== bundle.payload_b64) return "bad_payload"; // canonical re-encode rail
  // THE rehash gate: the launcher hashes the received bytes itself.
  if (sha256hex(decoded) !== bundle.declared_digest) return "rehash_mismatch";
  // THE local-fingerprint gate.
  if (fingerprintPubkey(bundle.pubkey_hex) !== bundle.pinned_fingerprint) return "fingerprint_mismatch";
  return null;
}

// =====================================================================
// THE DIGEST-VERIFY SEAM (the load-bearing rows)
// =====================================================================

test("DIGEST SEAM: a genuine hardware-style signature (Ed25519 over the raw 32 digest bytes) PASSES the digest path", () => {
  const c = makeGenuineCase();
  assert.equal(typeof verifySignatureDigest, "function", "verifySignatureDigest must exist");
  assert.equal(verifySignatureDigest(c.kp.pubHex, c.digest, c.sig), true, "the digest path must honor the genuine ceremony signature");
});

test("DIGEST SEAM: the payload-string path is NOT the only path - verifySignature REFUSES the genuine digest-signed signature", () => {
  const c = makeGenuineCase();
  // the poster's existing verifySignature verifies over the payload STRING; the genuine ceremony
  // signature is over the DIGEST, so it must NOT verify over the payload string. If it did, the
  // digest path would be redundant and the seam unproven.
  assert.equal(verifySignature(c.kp.pubHex, c.payload, c.sig), false, "payload-string path must refuse the digest-signed genuine signature");
  // ...and the digest path honors it (the two together prove the seam is real and honored).
  assert.equal(verifySignatureDigest(c.kp.pubHex, c.digest, c.sig), true);
});

test("DIGEST SEAM: digestOfPayload is sha256 of the frozen payload (the raw 32 bytes the key signs)", () => {
  const c = makeGenuineCase();
  assert.equal(typeof digestOfPayload, "function", "digestOfPayload must exist");
  assert.equal(digestOfPayload(c.payload), c.digest);
  assert.equal(digestOfPayload(c.payload), sha256hex(c.payload));
  assert.match(c.digest, /^[0-9a-f]{64}$/, "the digest is 64-hex = 32 raw bytes");
});

test("DIGEST SEAM: a payload-STRING signature (the PEM path's) does NOT satisfy the digest-verify seam", () => {
  const c = makeGenuineCase();
  const payloadStrSig = signPayload(c.kp.privateKey, c.payload); // signs the payload STRING
  assert.equal(verifySignature(c.kp.pubHex, c.payload, payloadStrSig), true, "sanity: the PEM signature verifies over the payload string");
  assert.equal(verifySignatureDigest(c.kp.pubHex, c.digest, payloadStrSig), false, "a payload-string signature must NOT verify over the digest bytes");
});

test("DIGEST SEAM: verifySignatureDigest is format-gated (A5) - malformed hex/length => false, never a throw", () => {
  const c = makeGenuineCase();
  assert.equal(verifySignatureDigest("zz-not-hex", c.digest, c.sig), false);
  assert.equal(verifySignatureDigest(c.kp.pubHex, "short", c.sig), false);
  assert.equal(verifySignatureDigest(c.kp.pubHex, c.digest, "abc"), false);
  assert.equal(verifySignatureDigest(c.kp.pubHex, c.digest, c.sig.slice(0, 127) + "g"), false);
  assert.equal(verifySignatureDigest(undefined, c.digest, c.sig), false);
  assert.equal(verifySignatureDigest(c.kp.pubHex, c.digest, null), false);
  assert.equal(verifySignatureDigest("f".repeat(64), c.digest, "f".repeat(128)), false, "well-formed wrong key => false, no throw");
});

// =====================================================================
// verify-before-fire: pass/fail paths, pin enforcement, honesty law, immutability
// =====================================================================

test("verify-before-fire: genuine digest-signature + pinned fingerprint => ok, no refusal row", () => {
  const c = makeGenuineCase();
  const t = tempLedger();
  const r = verifyLauncherBundle({
    config: c.config, frozen: c.frozen, accept: c.accept, contentId: c.contentId,
    rendered: c.rendered, targets: c.targets, staged: c.staged, confirmPrefix: c.confirmPrefix,
    ledger: t.ledger, dryRun: false,
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.tier, "hardware-key");
  assert.equal(r.keySource, "launcher-touch");
  assert.equal(r.signature, c.sig);
  assert.equal(r.pubHex, c.kp.pubHex);
  assert.equal(r.digest, c.digest);
  assert.equal(refusalRows(t.ledger).length, 0, "a passing verify writes no refusal row");
});

test("verify-before-fire: tampered signature => refusal row, no fire", () => {
  const c = makeGenuineCase();
  const t = tempLedger();
  const bad = { ...c.accept, signature: c.sig.slice(0, 126) + (c.sig[126] === "0" ? "1" : "0") };
  const r = verifyLauncherBundle({
    config: c.config, frozen: c.frozen, accept: bad, contentId: c.contentId,
    rendered: c.rendered, targets: c.targets, staged: c.staged, confirmPrefix: c.confirmPrefix,
    ledger: t.ledger, dryRun: false,
  });
  assert.equal(r.ok, false);
  assert.equal(r.refused, "verify-before-fire");
  assert.equal(refusalRows(t.ledger).length, 1, "a failing verify writes exactly one refusal row");
});

test("PIN ENFORCEMENT: unpinned fingerprint => refusal row, no fire", () => {
  const c = makeGenuineCase();
  const t = tempLedger();
  const unpinned = { ...c.config, signer_pubkey_fingerprints: ["ff".repeat(16)] }; // testFp absent
  const r = verifyLauncherBundle({
    config: unpinned, frozen: c.frozen, accept: c.accept, contentId: c.contentId,
    rendered: c.rendered, targets: c.targets, staged: c.staged, confirmPrefix: c.confirmPrefix,
    ledger: t.ledger, dryRun: false,
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, /pin|fingerprint/i);
  assert.equal(refusalRows(t.ledger).length, 1);
});

test("PIN ENFORCEMENT: a self-consistent but unpinned key pair is still refused (bundle-vs-pin cross-check)", () => {
  const c = makeGenuineCase();
  const t = tempLedger();
  // the accept's fingerprint agrees with its own pubkey, but that pubkey is not the pinned one
  const r = verifyLauncherBundle({
    config: { ...c.config, signer_pubkey_fingerprints: [] }, frozen: c.frozen, accept: c.accept,
    contentId: c.contentId, rendered: c.rendered, targets: c.targets, staged: c.staged,
    confirmPrefix: c.confirmPrefix, ledger: t.ledger, dryRun: false,
  });
  assert.equal(r.ok, false);
  assert.equal(refusalRows(t.ledger).length, 1);
});

test("HONESTY LAW: hardware-key tier with key_source != launcher-touch => refusal (tier-declared-not-proven made structural)", () => {
  const c = makeGenuineCase();
  const t = tempLedger();
  const dishonest = { ...c.accept, key_source: "env-file:600" };
  const r = verifyLauncherBundle({
    config: c.config, frozen: c.frozen, accept: dishonest, contentId: c.contentId,
    rendered: c.rendered, targets: c.targets, staged: c.staged, confirmPrefix: c.confirmPrefix,
    ledger: t.ledger, dryRun: false,
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, /launcher-touch|key_source|honesty/i);
  assert.equal(refusalRows(t.ledger).length, 1);
});

test("HONESTY LAW: signature_alg != ed25519 => refusal", () => {
  const c = makeGenuineCase();
  const t = tempLedger();
  const r = verifyLauncherBundle({
    config: c.config, frozen: c.frozen, accept: { ...c.accept, signature_alg: "rsa-pss" },
    contentId: c.contentId, rendered: c.rendered, targets: c.targets, staged: c.staged,
    confirmPrefix: c.confirmPrefix, ledger: t.ledger, dryRun: false,
  });
  assert.equal(r.ok, false);
  assert.equal(refusalRows(t.ledger).length, 1);
});

test("HONESTY LAW: signature_tier != hardware-key => refusal (the ceremony tier is hardware-key)", () => {
  const c = makeGenuineCase();
  const t = tempLedger();
  const r = verifyLauncherBundle({
    config: c.config, frozen: c.frozen, accept: { ...c.accept, signature_tier: "agent-affirmed" },
    contentId: c.contentId, rendered: c.rendered, targets: c.targets, staged: c.staged,
    confirmPrefix: c.confirmPrefix, ledger: t.ledger, dryRun: false,
  });
  assert.equal(r.ok, false);
  assert.equal(refusalRows(t.ledger).length, 1);
});

test("IMMUTABILITY: mutating the frozen payload after stage-confirm is inert (refusal, no fire)", () => {
  const c = makeGenuineCase();
  const t = tempLedger();
  const mutated = { ...c.frozen, payload: c.frozen.payload.replace("seams-publish-intent", "seams-publish-intentX") };
  const r = verifyLauncherBundle({
    config: c.config, frozen: mutated, accept: c.accept, contentId: c.contentId,
    rendered: c.rendered, targets: c.targets, staged: c.staged, confirmPrefix: c.confirmPrefix,
    ledger: t.ledger, dryRun: false,
  });
  assert.equal(r.ok, false, "a mutated frozen payload must not verify (the signature is bound to the frozen bytes)");
  assert.equal(refusalRows(t.ledger).length, 1);
});

test("IMMUTABILITY: content_id divergence between frozen payload and the file => refusal", () => {
  const c = makeGenuineCase();
  const t = tempLedger();
  const r = verifyLauncherBundle({
    config: c.config, frozen: c.frozen, accept: c.accept, contentId: "ab".repeat(32),
    rendered: c.rendered, targets: c.targets, staged: c.staged, confirmPrefix: c.confirmPrefix,
    ledger: t.ledger, dryRun: false,
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, /content_id/i);
  assert.equal(refusalRows(t.ledger).length, 1);
});

test("IMMUTABILITY: confirm-prefix divergence between the typed confirm and the frozen payload => refusal", () => {
  const c = makeGenuineCase();
  const t = tempLedger();
  const r = verifyLauncherBundle({
    config: c.config, frozen: c.frozen, accept: c.accept, contentId: c.contentId,
    rendered: c.rendered, targets: c.targets, staged: c.staged, confirmPrefix: "00000000",
    ledger: t.ledger, dryRun: false,
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, /confirm/i);
  assert.equal(refusalRows(t.ledger).length, 1);
});

test("refusal row shape: kind=canonical, type=refusal, closed key set, 64-hex content_id", () => {
  const c = makeGenuineCase();
  const t = tempLedger();
  verifyLauncherBundle({
    config: { ...c.config, signer_pubkey_fingerprints: [] }, frozen: c.frozen, accept: c.accept,
    contentId: c.contentId, rendered: c.rendered, targets: c.targets, staged: c.staged,
    confirmPrefix: c.confirmPrefix, ledger: t.ledger, dryRun: false,
  });
  const rows = refusalRows(t.ledger);
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.kind, "canonical");
  assert.equal(row.type, "refusal");
  assert.equal(row.content_id, c.contentId);
  assert.equal(row.stage, "verify-before-fire");
  assert.equal(typeof row.reason, "string");
  // the row must validate against the ledger's closed vocabulary
  assert.equal(validateRow({ v: 1, ...row }), true);
});

// =====================================================================
// bundle contract round-trip (the launcher's validateSignBundle contract)
// =====================================================================

test("BUNDLE ROUND-TRIP: the stage-confirm bundle satisfies the launcher's validateSignBundle contract", () => {
  const c = makeGenuineCase();
  assert.equal(launcherBundleOracle(c.frozen.bundle), null, `bundle rejected by the launcher contract oracle: ${launcherBundleOracle(c.frozen.bundle)}`);
  // the rehash gate: sha256(decoded payload_b64) === declared_digest === sha256(payload)
  const decoded = Buffer.from(c.frozen.bundle.payload_b64, "base64");
  assert.equal(sha256hex(decoded), c.frozen.bundle.declared_digest);
  assert.equal(sha256hex(decoded), c.digest);
  assert.equal(decoded.toString("utf8"), c.payload, "the bundle carries the exact frozen payload bytes");
  // the fingerprint gate: the bundle pubkey derives to the bundle pin
  assert.equal(fingerprintPubkey(c.frozen.bundle.pubkey_hex), c.frozen.bundle.pinned_fingerprint);
});

test("BUNDLE ROUND-TRIP: a lying declared digest dies at the launcher rehash gate (oracle)", () => {
  const c = makeGenuineCase();
  const lying = { ...c.frozen.bundle, declared_digest: "ab".repeat(32) };
  assert.equal(launcherBundleOracle(lying), "rehash_mismatch");
});

test("BUNDLE ROUND-TRIP: an inconsistent pubkey/pin pair dies at the launcher fingerprint gate (oracle)", () => {
  const c = makeGenuineCase();
  const other = generateTestKeyPair();
  // pubkey_hex stays the genuine key, but pinned_fingerprint claims the FOREIGN key's fingerprint:
  // the launcher derives the fingerprint from the pubkey LOCALLY and it will not match the claim.
  const inconsistent = { ...c.frozen.bundle, pinned_fingerprint: fingerprintPubkey(other.pubHex) };
  assert.equal(launcherBundleOracle(inconsistent), "fingerprint_mismatch", "a pubkey whose local derivation != the claimed pin dies at the fingerprint gate");
});

// =====================================================================
// INTEGRATION: cmdStageConfirm emission + cmdPublish wiring (isolated state root)
// =====================================================================

function isolatedEnv() {
  const dir = mkdtempSync(`${tmpdir()}/seams-2pc-int-`);
  mkdirSync(`${dir}/state`, { recursive: true });
  return dir;
}
// the fixture post's REAL content_id (sha256 of its bytes) - the consent gate + the frozen payload
// both bind this, so the typed --confirm prefix must be a prefix of it.
function postContentId() { return sha256hex(readFileSync(resolve(BASE_DIR, FIXTURE_POST))); }
// A chmod-600 env file (the live gate's envPermsWarn hard-fails anything but 600/400; the tracked
// test/fake-env is 644). The fake credentials let the fan-out render; BRIX_SSH_TARGET is
// deliberately absent so the live deposit fails fast and is tolerated by the fire rows.
function testEnvFile(dir) {
  const p = `${dir}/env`;
  writeFileSync(p, [
    "REDDIT_CLIENT_ID=FAKE-not-a-real-client-id",
    "REDDIT_CLIENT_SECRET=FAKE-no…cret",
    "REDDIT_USERNAME=seams-2pc-fake",
    "REDDIT_PASSWORD=FAKE-n…word",
    "FEDIVERSE_TOKEN=FAKE-r…x-0",
    "NOSTR_PRIVATE_KEY=07ce17…9137",
  ].join("\n") + "\n", { mode: 0o600 });
  return p;
}

test("INTEGRATION: cmdStageConfirm freezes the canonical payload + emits the handoff bundle", () => {
  assert.equal(typeof cmdStageConfirm, "function", "cmdStageConfirm must exist");
  assert.equal(typeof _setTestHooks, "function", "_setTestHooks must exist");
  writeFixturePost();
  const dir = isolatedEnv();
  const c = makeGenuineCase();
  const cfgPath = `${dir}/config.json`;
  writeFileSync(cfgPath, JSON.stringify(c.config, null, 2));
  try {
    _setTestHooks({ stateRoot: dir, configPath: cfgPath });
    cmdStage({ file: FIXTURE_POST });
    const sc = cmdStageConfirm({ file: FIXTURE_POST });
    assert.equal(typeof sc.contentId, "string");
    const frozen = JSON.parse(readFileSync(`${dir}/state/frozen.json`, "utf8"));
    assert.equal(frozen.content_id, sc.contentId);
    assert.equal(frozen.digest, sha256hex(frozen.payload), "the frozen digest is sha256 of the frozen payload");
    assert.equal(frozen.confirm_prefix, sc.contentId.slice(0, 12));
    const bundle = JSON.parse(readFileSync(`${dir}/state/handoff-bundle.json`, "utf8"));
    assert.equal(launcherBundleOracle(bundle), null, `emitted bundle rejected by the launcher oracle: ${launcherBundleOracle(bundle)}`);
    assert.equal(bundle.declared_digest, frozen.digest);
    assert.equal(bundle.pubkey_hex, c.config.hardware_signer_pubkey_hex);
    assert.equal(bundle.pinned_fingerprint, fingerprintPubkey(c.config.hardware_signer_pubkey_hex));
  } finally {
    _resetTestHooks();
    removeFixturePost();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("INTEGRATION: cmdPublish --from-launcher with an UNPINNED key writes a refusal row and does NOT fire", async () => {
  writeFixturePost();
  const dir = isolatedEnv();
  const keyA = generateTestKeyPair(); // the config's pinned hardware key
  const keyB = generateTestKeyPair(); // the accept's key - its fingerprint is NOT pinned
  const fpA = fingerprintPubkey(keyA.pubHex);
  const fpB = fingerprintPubkey(keyB.pubHex);
  const cfgPath = `${dir}/config.json`;
  writeFileSync(cfgPath, JSON.stringify({ ...loadConfig(), live_enabled: true, signer_pubkey_fingerprints: [fpA], hardware_signer_pubkey_hex: keyA.pubHex, hardware_signer_serial: "28604731", banned_words: [] }, null, 2));
  const prevApproved = process.env.SEAMS_LIVE_APPROVED;
  process.env.SEAMS_LIVE_APPROVED = "1";
  try {
    _setTestHooks({ stateRoot: dir, configPath: cfgPath });
    cmdStage({ file: FIXTURE_POST });
    cmdStageConfirm({ file: FIXTURE_POST }); // freezes with keyA (the config's hardware key)
    const frozen = JSON.parse(readFileSync(`${dir}/state/frozen.json`, "utf8"));
    // the accept: keyB signs the frozen digest (raw 32 bytes), but fpB is NOT in the config allowlist
    const sigB = csign(null, Buffer.from(frozen.digest, "hex"), keyB.privateKey).toString("hex");
    const acceptPath = `${dir}/accept.json`;
    writeFileSync(acceptPath, JSON.stringify({ signature: sigB, signature_pubkey: keyB.pubHex, signature_alg: "ed25519", signature_tier: "hardware-key", key_source: "launcher-touch", key_pubkey_fingerprint: fpB }, null, 2));
    const out = await cmdPublish({
      file: FIXTURE_POST, confirmPrefix: frozen.content_id.slice(0, 12), dryRun: false,
      fromLauncher: acceptPath, envPath: testEnvFile(dir), quiet: true, only: ["reddit"],
    });
    assert.equal(out.ok, false);
    assert.equal(out.refused, "verify-before-fire");
    // the refusal row landed on the live ledger; NO intent/result/deposit row fired
    const led = new Ledger(`${dir}/ledger.jsonl`);
    assert.equal(refusalRows(led).length, 1, "the unpinned-key refusal wrote exactly one refusal row");
    assert.equal(led.rows().filter((r) => r.type === "intent").length, 0, "no intent row - the fire never started");
    assert.equal(led.rows().filter((r) => r.type === "result").length, 0, "no result row - nothing fired");
    assert.equal(led.rows().filter((r) => r.type === "deposit").length, 0, "no deposit row - the fire never half-happened");
  } finally {
    _resetTestHooks();
    if (prevApproved === undefined) delete process.env.SEAMS_LIVE_APPROVED; else process.env.SEAMS_LIVE_APPROVED = prevApproved;
    removeFixturePost();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("INTEGRATION: cmdPublish --from-launcher with a GENUINE digest-signature + pinned key VERIFIES and reaches the intent row", async () => {
  writeFixturePost();
  const dir = isolatedEnv();
  const kp = generateTestKeyPair(); // the config's hardware key AND the signer of the frozen digest
  const testFp = fingerprintPubkey(kp.pubHex);
  const cfgPath = `${dir}/config.json`;
  writeFileSync(cfgPath, JSON.stringify({ ...loadConfig(), live_enabled: true, signer_pubkey_fingerprints: [testFp], hardware_signer_pubkey_hex: kp.pubHex, hardware_signer_serial: "28604731", banned_words: [] }, null, 2));
  const prevApproved = process.env.SEAMS_LIVE_APPROVED;
  process.env.SEAMS_LIVE_APPROVED = "1";
  try {
    _setTestHooks({ stateRoot: dir, configPath: cfgPath });
    cmdStage({ file: FIXTURE_POST });
    cmdStageConfirm({ file: FIXTURE_POST }); // freezes with kp (the config's hardware key)
    const frozen = JSON.parse(readFileSync(`${dir}/state/frozen.json`, "utf8"));
    // THE GENUINE CEREMONY SIGNATURE: kp signs the frozen digest (raw 32 bytes), not the payload string
    const sig = csign(null, Buffer.from(frozen.digest, "hex"), kp.privateKey).toString("hex");
    const acceptPath = `${dir}/accept.json`;
    writeFileSync(acceptPath, JSON.stringify({ signature: sig, signature_pubkey: kp.pubHex, signature_alg: "ed25519", signature_tier: "hardware-key", key_source: "launcher-touch", key_pubkey_fingerprint: testFp }, null, 2));
    const out = await cmdPublish({
      file: FIXTURE_POST, confirmPrefix: frozen.content_id.slice(0, 12), dryRun: false,
      fromLauncher: acceptPath, envPath: testEnvFile(dir), quiet: true, only: ["reddit"],
    });
    // the verify PASSED (no refusal); the fire was reached. The reddit fan-out + BRIX deposit
    // fail in this offline test (no creds / no BRIX_SSH_TARGET) and are tolerated - the load-bearing
    // observable is that the intent row landed carrying the launcher signature + hardware-key tier.
    const led = new Ledger(`${dir}/ledger.jsonl`);
    assert.equal(refusalRows(led).length, 0, "a genuine pinned digest-signature must not refuse");
    const intents = led.rows().filter((r) => r.type === "intent");
    assert.equal(intents.length, 1, "the verify passed => the intent row landed (the fire was reached)");
    const intent = intents[0];
    assert.equal(intent.signature_tier, "hardware-key");
    assert.equal(intent.key_source, "launcher-touch");
    assert.equal(intent.signature, sig);
    assert.equal(intent.signature_pubkey, kp.pubHex);
    assert.equal(intent.key_pubkey_fingerprint, testFp);
    // the persisted intent signature verifies over the frozen digest (the digest seam, end to end)
    assert.equal(verifySignatureDigest(intent.signature_pubkey, sha256hex(intent.signed_payload), intent.signature), true);
  } finally {
    _resetTestHooks();
    if (prevApproved === undefined) delete process.env.SEAMS_LIVE_APPROVED; else process.env.SEAMS_LIVE_APPROVED = prevApproved;
    removeFixturePost();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("INTEGRATION: legacy PEM live path is retired - live without --from-launcher refuses, no live row", async () => {
  writeFixturePost();
  const dir = isolatedEnv();
  const cfgPath = `${dir}/config.json`;
  writeFileSync(cfgPath, JSON.stringify({ ...loadConfig(), live_enabled: true, banned_words: [] }, null, 2));
  const prevApproved = process.env.SEAMS_LIVE_APPROVED;
  process.env.SEAMS_LIVE_APPROVED = "1";
  try {
    _setTestHooks({ stateRoot: dir, configPath: cfgPath });
    cmdStage({ file: FIXTURE_POST });
    const out = await cmdPublish({
      file: FIXTURE_POST, confirmPrefix: postContentId().slice(0, 12), dryRun: false,
      tier: "hardware-key", envPath: testEnvFile(dir), quiet: true, only: ["reddit"],
    });
    assert.equal(out.ok, false, "a live publish without the launcher bundle must refuse");
    assert.match(String(out.refused ?? ""), /two-phase|launcher|live-gate/);
    const led = existsSync(`${dir}/ledger.jsonl`) ? new Ledger(`${dir}/ledger.jsonl`) : null;
    assert.equal(led ? led.rows().filter((r) => r.type === "intent").length : 0, 0, "no live intent row - the PEM path cannot produce a live row");
  } finally {
    _resetTestHooks();
    if (prevApproved === undefined) delete process.env.SEAMS_LIVE_APPROVED; else process.env.SEAMS_LIVE_APPROVED = prevApproved;
    removeFixturePost();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("INTEGRATION: legacy PEM path still produces dry-run/agent-affirmed rows (unchanged)", async () => {
  writeFixturePost();
  const dir = isolatedEnv();
  const cfgPath = `${dir}/config.json`;
  writeFileSync(cfgPath, JSON.stringify({ ...loadConfig(), banned_words: [] }, null, 2));
  try {
    _setTestHooks({ stateRoot: dir, configPath: cfgPath });
    cmdStage({ file: FIXTURE_POST });
    const out = await cmdPublish({
      file: FIXTURE_POST, confirmPrefix: postContentId().slice(0, 12), dryRun: true,
      envPath: `${BASE_DIR}/test/fake-env`, quiet: true,
    });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.tier, "agent-affirmed");
    const led = new Ledger(`${dir}/test-ledger.jsonl`);
    const deposits = led.rows().filter((r) => r.type === "deposit");
    assert.equal(deposits.length, 1);
    assert.equal(deposits[0].signature_tier, "agent-affirmed");
    assert.equal(deposits[0].dry_run, true);
  } finally {
    _resetTestHooks();
    removeFixturePost();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("INTEGRATION: agent-affirmed stays refused for live (A2 law unchanged)", () => {
  assert.throws(() => validateTier("agent-affirmed", { dryRun: false }), /agent-affirmed.*refused for live|self-consent/i);
  const c = makeGenuineCase();
  const problems = liveGate({ config: { ...c.config, signer_pubkey_fingerprints: ["x".repeat(32)] }, envFile: { path: "x", missing: false, mode: "600", env: {} }, tier: "agent-affirmed" });
  assert.ok(problems.some((p) => /agent-affirmed/.test(p)), "agent-affirmed is refused for live");
});

test("INTEGRATION: the live gate accepts a well-formed launcher bundle (tier/key_source/alg structural checks)", () => {
  const c = makeGenuineCase();
  const problems = liveGate({
    config: { ...c.config, live_enabled: true },
    envFile: { path: "x", missing: false, mode: "600", env: {} },
    tier: undefined,
    launcherBundle: c.accept,
  });
  // only phase-gates (live_enabled/SEAMS_LIVE_APPROVED) may remain; the bundle's tier/key_source/alg are structurally valid
  assert.ok(!problems.some((p) => /signature_tier|key_source|signature_alg/.test(p)), `bundle structural problems: ${problems.join(" | ")}`);
});

test("INTEGRATION: the live gate refuses a launcher bundle whose key_source is not launcher-touch", () => {
  const c = makeGenuineCase();
  const problems = liveGate({
    config: { ...c.config, live_enabled: true },
    envFile: { path: "x", missing: false, mode: "600", env: {} },
    tier: undefined,
    launcherBundle: { ...c.accept, key_source: "env-file:600" },
  });
  assert.ok(problems.some((p) => /launcher-touch|key_source/.test(p)), `key_source problem expected: ${problems.join(" | ")}`);
});
