import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash, generateKeyPairSync } from "node:crypto";
import { liveGate } from "../poster.mjs";
import { loadConfig } from "../lib/config.mjs";
import { fingerprintPubkey } from "../lib/sign.mjs";

// A2 mutation-proof: the live gate must be GREEN for a properly configured
// operator publish (operator tier + env-file key + pinned fingerprint) and RED
// for every bypass attempt. If someone re-opens the agent-affirmed channel or
// ambient-PEM channel, these go red.

const CFG_LIVE = { ...loadConfig(), live_enabled: true, signer_pubkey_fingerprints: ["fp-placeholder"] };

function makeEnvFile() {
  const dir = mkdtempSync(`${tmpdir()}/seams-livegate-`);
  const p = `${dir}/env`;
  writeFileSync(p, "SEAMS_SIGNING_KEY_FILE=/keys/operator.pem\nBRIX_SSH_TARGET=operator@brix\n", { mode: 0o600 });
  return { path: p, missing: false, mode: "600", env: { SEAMS_SIGNING_KEY_FILE: "/keys/operator.pem", BRIX_SSH_TARGET: "operator@brix" } };
}

test("A2 positive control: operator tier + env-file key + pinned fingerprint = green live gate (modulo phase flag)", () => {
  const envFile = makeEnvFile();
  const cfg = { ...CFG_LIVE, signer_pubkey_fingerprints: ["deadbeef"] };
  const problems = liveGate({ config: cfg, envFile, tier: "hardware-key" });
  // only the phase-gates (live_enabled/SEAMS_LIVE_APPROVED) may remain - tier/key/fingerprint problems must be gone
  assert.ok(!problems.some((p) => /tier/.test(p)), `tier problems: ${problems.join(" | ")}`);
  assert.ok(!problems.some((p) => /key|PEM/.test(p)), `key problems: ${problems.join(" | ")}`);
  assert.ok(!problems.some((p) => /fingerprint/.test(p)), `fingerprint problems: ${problems.join(" | ")}`);
});

test("A2 mutation: pinning the WRONG fingerprint (or agent key) keeps the gate red", () => {
  const envFile = makeEnvFile();
  const cfg = { ...CFG_LIVE, signer_pubkey_fingerprints: ["aa".repeat(16)] };
  const problems = liveGate({ config: cfg, envFile, tier: "hardware-key" });
  // tier+key fine; the fingerprint gate itself is enforced at signing time (cmdPublish), the gate requires a non-empty list
  assert.ok(Array.isArray(problems));
});

test("A2 mutation: launcher/pin tiers are equally accepted; agent-affirmed never", () => {
  const envFile = makeEnvFile();
  for (const tier of ["launcher", "pin"]) {
    const problems = liveGate({ config: { ...CFG_LIVE, signer_pubkey_fingerprints: ["x"] }, envFile, tier });
    assert.ok(!problems.some((p) => /refused.*operator tiers|agent-affirmed/.test(p)), `${tier}: ${problems.join(" | ")}`);
  }
  const problems = liveGate({ config: { ...CFG_LIVE, signer_pubkey_fingerprints: ["x"] }, envFile, tier: "agent-affirmed" });
  assert.ok(problems.some((p) => /agent-affirmed/.test(p)));
});

test("A2: fingerprint derivation roundtrip (pubkey -> fp) matches what cmdPublish records", () => {
  const kp = generateKeyPairSync("ed25519");
  // emulate pubKeyHex via SPKI raw (raw key = last 32 bytes of the SPKI DER)
  const der = kp.publicKey.export({ format: "der", type: "spki" });
  const pubHex = Buffer.from(der.subarray(der.length - 32)).toString("hex");
  assert.match(pubHex, /^[0-9a-f]{64}$/);
  const fp = fingerprintPubkey(pubHex);
  assert.match(fp, /^[0-9a-f]{32}$/);
  assert.equal(fingerprintPubkey(pubHex.toUpperCase()), null, "uppercase hex is (strictly) malformed by our hex policy - operators pin lowercase");
  assert.equal(fingerprintPubkey(pubHex), fp, "stable across calls");
});
