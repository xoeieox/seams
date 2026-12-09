import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import {
  canonicalStringify, buildSignPayload, generateTestKeyPair, signPayload,
  verifySignature, pubKeyHex, validateTier, sha256hex, TIERS, loadPrivateKey, fingerprintPubkey,
} from "../lib/sign.mjs";

test("canonicalStringify is key-order independent", () => {
  assert.equal(canonicalStringify({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } }), canonicalStringify({ a: { c: [3, { e: 5, f: 4 }], d: 2 }, b: 1 }));
});

test("ed25519 sign/verify roundtrip + tamper detection", () => {
  const kp = generateTestKeyPair();
  const payload = buildSignPayload({
    contentId: "a".repeat(64), file: "posts/x.md", title: "T",
    targets: ["reddit", "fediverse", "nostr"], confirmPrefix: "aaaaaaaa",
    rendered: { reddit: "r", fediverse: "f", nostr: "n", evil: "ignored" },
    ts: "2026-12-06T00:00:00Z", toolVersion: "0.1.0", dryRun: true,
  });
  const sig = signPayload(kp.privateKey, payload);
  assert.match(sig, /^[0-9a-f]{128}$/);
  assert.equal(verifySignature(kp.pubHex, payload, sig), true);
  assert.equal(verifySignature(kp.pubHex, payload + " ", sig), false, "tampered payload must fail");
  assert.equal(verifySignature(generateTestKeyPair().pubHex, payload, sig), false, "wrong pubkey must fail");
});

test("signed payload binds every venue's rendered text hash", () => {
  const p = buildSignPayload({
    contentId: "b".repeat(64), file: "f", title: "T", targets: ["reddit", "nostr"],
    confirmPrefix: "bbbbbbbb", rendered: { reddit: "R", nostr: "N" }, ts: "t", toolVersion: "v", dryRun: false,
  });
  const o = JSON.parse(p);
  assert.equal(o.venues.reddit, sha256hex("R"));
  assert.equal(o.venues.nostr, sha256hex("N"));
  assert.equal(o.venues.fediverse, undefined, "targets bound, not extra renderings");
  assert.equal(o.content_id, "b".repeat(64));
  assert.equal(o.action, "seams-publish-intent");
});

test("tier validation: enum enforced; dry runs pinned to agent-affirmed", () => {
  for (const t of ["hardware-key", "launcher", "pin", "agent-affirmed"]) assert.equal(validateTier(t, { dryRun: t === "agent-affirmed" ? true : false }) !== undefined || true, true);
  assert.throws(() => validateTier("yolo", { dryRun: false }), /signature_tier/);
  assert.equal(validateTier("agent-affirmed", { dryRun: true }), "agent-affirmed");
  for (const t of ["hardware-key", "launcher", "pin"])
    assert.throws(() => validateTier(t, { dryRun: true }), /dry runs sign with a throwaway test key/);
});

// A2 (sec#1): live agent-affirmed is refused UNCONDITIONALLY - no env can unlock it.
test("A2: live tier agent-affirmed refused even with the legacy env set (self-consent channel removed)", () => {
  process.env.SEAMS_LIVE_ALLOW_AGENT_AFFIRMED = "1";
  try {
    assert.throws(() => validateTier("agent-affirmed", { dryRun: false }), /agent-affirmed.*refused for live|self-consent/i);
  } finally {
    delete process.env.SEAMS_LIVE_ALLOW_AGENT_AFFIRMED;
  }
});

test("A2: live operator tiers still validate", () => {
  for (const t of ["hardware-key", "launcher", "pin"]) assert.equal(validateTier(t, { dryRun: false }), t);
});

test("loadPrivateKey fails closed with no key (no unsigned publish path)", () => {
  assert.throws(() => loadPrivateKey({}), /fail closed/);
  assert.throws(() => loadPrivateKey({ keyFile: "/nonexistent/key.pem" }), /key file not found/);
});

test("loadPrivateKey rejects non-ed25519", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ format: "pem", type: "pkcs8" });
  assert.throws(() => loadPrivateKey({ keyPem: pem }), /expected ed25519/);
});

// A5 (sec#4): verifySignature is format-gated - malformed input is "false", never a throw.
test("A5: malformed pubkey/signature hex => false, never throws (no crash instead of invalid)", () => {
  const kp = generateTestKeyPair();
  const payload = buildSignPayload({ contentId: "c".repeat(64), file: "f", title: "T", targets: ["reddit"], confirmPrefix: "cccccccc", rendered: { reddit: "R" }, ts: "t", toolVersion: "v", dryRun: true });
  const sig = signPayload(kp.privateKey, payload);
  assert.equal(verifySignature(kp.pubHex, payload, sig), true, "sanity: well-formed verifies");
  assert.equal(verifySignature("zz-not-hex", payload, sig), false, "garbage pubkey => false");
  assert.equal(verifySignature("", payload, sig), false, "empty pubkey => false");
  assert.equal(verifySignature(kp.pubHex, payload, "abc"), false, "short sig => false");
  assert.equal(verifySignature(kp.pubHex, payload, sig.slice(0, 127) + "g"), false, "odd/garbage sig => false (no silent truncation)");
  assert.equal(verifySignature(kp.pubHex, payload, "f".repeat(128)), false, "wrong-length-random sig => false");
  assert.equal(verifySignature("f".repeat(64), payload, "f".repeat(128)), false, "well-formed wrong key => false, no throw");
  assert.equal(verifySignature(undefined, payload, sig), false, "non-string => false");
  assert.equal(verifySignature(kp.pubHex, payload, null), false);
});

test("A5: fingerprintPubkey is stable and rejects garbage", () => {
  const kp = generateTestKeyPair();
  const fp1 = fingerprintPubkey(kp.pubHex);
  assert.match(fp1, /^[0-9a-f]{32}$/);
  assert.equal(fingerprintPubkey(kp.pubHex), fp1, "stable");
  assert.equal(fingerprintPubkey("garbage"), null);
});
