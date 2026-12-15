import { test } from "node:test";
import assert from "node:assert/strict";
import { validateConfig } from "../lib/config.mjs";

// B1 companion: config validation refuses shell-reaching values at load.
test("config: deposit_dir metachars refused at load", () => {
  assert.throws(() => validateConfig({ brix: { deposit_dir: "/room/x; rm -rf /" } }), /refused/);
  assert.throws(() => validateConfig({ brix: { deposit_dir: "/room/$(id)" } }), /refused/);
  assert.throws(() => validateConfig({ brix: { deposit_dir: "/room/../etc" } }), /refused/);
  assert.throws(() => validateConfig({ brix: { deposit_dir: "relative" } }), /refused/);
});

test("config: well-formed values pass", () => {
  assert.equal(validateConfig({ brix: { deposit_dir: "/room/seams" } }), true);
  assert.equal(validateConfig({ brix: { deposit_dir: "/room/seams/sub.dir-1" } }), true);
});

test("config: fingerprint list must be 32-hex entries", () => {
  assert.throws(() => validateConfig({ signer_pubkey_fingerprints: ["nothex"] }), /32-hex/);
  assert.throws(() => validateConfig({ signer_pubkey_fingerprints: "x" }), /array/);
  assert.equal(validateConfig({ signer_pubkey_fingerprints: ["ab".repeat(16)] }), true);
});
