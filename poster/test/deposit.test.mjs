import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { writeTestArtifact, verifyArtifact, buildDepositRow } from "../lib/deposit.mjs";
import { signPayload, generateTestKeyPair, buildSignPayload, sha256hex } from "../lib/sign.mjs";

const BYTES = Buffer.from("---\ntitle: X\n---\n\nbody bytes\n", "utf8");
const CID = createHash("sha256").update(BYTES).digest("hex");

test("test artifact is byte-identical and re-hash verified", () => {
  const base = mkdtempSync(`${tmpdir()}/seams-dep-`);
  const a = writeTestArtifact({ baseDir: base, contentId: CID, fileBytes: BYTES, provenance: { file: "posts/x.md" } });
  assert.equal(a.verified, true);
  assert.equal(a.host, "test");
  assert.deepEqual(readFileSync(a.path), BYTES, "byte-identity is the conformance proof");
  assert.ok(existsSync(`${base}/test-artifacts/${CID}.provenance.json`));
});

test("tampered artifact fails verification", () => {
  const base = mkdtempSync(`${tmpdir()}/seams-dep2-`);
  const a = writeTestArtifact({ baseDir: base, contentId: CID, fileBytes: BYTES, provenance: {} });
  writeFileSync(a.path, "---\ntitle: X\n---\n\nTAMPERED\n");
  assert.equal(verifyArtifact(a.path, CID).verified, false);
});

test("buildDepositRow REFUSES an unsigned row (Erah law 2026-12-06, fail closed)", () => {
  assert.throws(() => buildDepositRow({
    contentId: CID, title: "T", tags: ["t"], canonical: { url: "u", kind: "repo" },
    artifact: { path: "p", host: "test", sha256: CID, verified: true }, platforms: {},
    signature: undefined, signaturePubkey: "a".repeat(64), signatureTier: "agent-affirmed", signedPayload: "{}",
  }), /refusing unsigned deposit row/);
});

test("deposit row carries signature + tier + payload hash; pointer-pure (no content bytes)", () => {
  const kp = generateTestKeyPair();
  const payload = buildSignPayload({ contentId: CID, file: "f", title: "T", targets: ["reddit"], confirmPrefix: "aaaaaaaa", rendered: { reddit: "R" }, ts: "t", toolVersion: "v", dryRun: true });
  const sig = signPayload(kp.privateKey, payload);
  const row = buildDepositRow({
    contentId: CID, title: "T", tags: ["shapes"], canonical: { url: "https://x/y.md", kind: "repo" },
    artifact: { path: "/room/seams/x.md", host: "test", sha256: CID, verified: true },
    platforms: { reddit: "simulated:reddit" }, supersedes: null,
    signature: sig, signaturePubkey: kp.pubHex, signatureTier: "agent-affirmed", signedPayload: payload, dryRun: true,
  });
  assert.equal(row.kind, "canonical");
  assert.equal(row.type, "deposit");
  assert.equal(row.signature, sig);
  assert.equal(row.signature_tier, "agent-affirmed");
  assert.equal(row.signature_alg, "ed25519");
  assert.equal(row.signed_payload_sha256, sha256hex(payload));
  assert.equal(row.dry_run, true);
  assert.equal(row.supersedes, null);
  const dump = JSON.stringify(row);
  assert.ok(!dump.includes("body bytes"), "pointer-pure: no content bytes in ledger rows");
});

test("supersedes link carried for edited posts (new content_id, old rows untouched)", () => {
  const kp = generateTestKeyPair();
  const row = buildDepositRow({
    contentId: CID, title: "T", tags: [], canonical: { url: "u", kind: "room" },
    artifact: { path: "p", host: "test", sha256: CID, verified: true }, platforms: {},
    supersedes: "e".repeat(64), signature: signPayload(kp.privateKey, "p"), signaturePubkey: kp.pubHex,
    signatureTier: "agent-affirmed", signedPayload: "p", dryRun: true,
  });
  assert.equal(row.supersedes, "e".repeat(64));
});
