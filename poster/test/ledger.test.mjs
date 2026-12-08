import { test } from "node:test";
import assert from "node:assert/strict";
import require from "node:module";
import { Ledger, validateRow } from "../lib/ledger.mjs";
import { mkdtempSync, readFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
const fsx = require.createRequire(import.meta.url);
const fsAppend = fsx("node:fs").appendFileSync;

const CID = "c".repeat(64);
function tmpLedger() { return new Ledger(`${mkdtempSync(`${tmpdir()}/seams-ledger-`)}/ledger.jsonl`); }

test("append adds v field and persists JSONL", () => {
  const l = tmpLedger();
  l.append({ kind: "canonical", type: "intent", ts: "t", content_id: CID, file: "posts/x.md", title: "T", targets: ["reddit"] });
  const raw = readFileSync(l.path, "utf8").trim().split("\n");
  assert.equal(raw.length, 1);
  assert.equal(JSON.parse(raw[0]).v, 1);
});

test("append-only: second append does not rewrite the first line", () => {
  const l = tmpLedger();
  l.append({ kind: "canonical", type: "intent", ts: "t1", content_id: CID, file: "f", title: "T", targets: ["reddit"] });
  const first = readFileSync(l.path, "utf8");
  l.append({ kind: "social-state", type: "result", ts: "t2", content_id: CID, target: "reddit", status: "ok" });
  assert.ok(readFileSync(l.path, "utf8").startsWith(first));
});

test("kind discriminator enforced (canonical|social-state only)", () => {
  assert.throws(() => validateRow({ v: 1, kind: "mystery", type: "intent", ts: "t", content_id: CID }), /kind must be canonical\|social-state/);
});

test("one-way reference rule: canonical rows never carry platform state", () => {
  assert.throws(() => validateRow({ v: 1, kind: "canonical", type: "intent", ts: "t", content_id: CID, state_digest: "a".repeat(64) }), /must not carry state_digest|unknown key/);
  assert.throws(() => validateRow({ v: 1, kind: "canonical", type: "intent", ts: "t", content_id: CID, url: "https://x" }), /must not carry platform state|unknown key/);
  assert.throws(() => validateRow({ v: 1, kind: "canonical", type: "state-snapshot", ts: "t", content_id: CID, state_digest: "zz" }), /state_digest must be 64-hex|must not carry state_digest/);
});

// --- A6 hardening tests (sec#5): untrusted ledger bytes parsed defensively ---

test("A6: __proto__ keys are dropped by the parse reviver (no prototype pollution)", () => {
  const l = tmpLedger();
  
  fsAppend(l.path, JSON.stringify({ v: 1, kind: "social-state", type: "result", ts: "t", content_id: CID, target: "x", status: "ok" }) + '\n{"v":1,"kind":"canonical","type":"intent","ts":"t","content_id":"' + CID + '","__proto__":{"isAdmin":true},"file":"posts/x.md","title":"T","targets":[]}\n');
  const rows = l.rows();
  assert.equal(rows.length, 2);
  assert.equal(({}).isAdmin, undefined, "Object prototype must not be polluted");
  assert.equal(rows[1].isAdmin, undefined);
  assert.equal(rows[1].file, "posts/x.md");
  const fresh = {};
  for (const k of Object.keys(rows[1])) if (k === "__proto__") assert.fail("__proto__ own property survived");
  assert.ok(fresh);
});

test("A6: __-prefixed keys are stripped (no trusted-field shadowing)", () => {
  const l = tmpLedger();
  
  fsAppend(l.path, '{"v":1,"kind":"canonical","type":"intent","ts":"t","content_id":"' + CID + '","__line":99999,"file":"f","title":"T","targets":[]}\n');
  const rows = l.rows();
  assert.equal(rows[0].__line, 1, "__line is tool-assigned, not spoofable from ledger bytes");
});

test("A6: __line is non-enumerable on parsed rows", () => {
  const l = tmpLedger();
  l.append({ kind: "canonical", type: "intent", ts: "t", content_id: CID, file: "f", title: "T", targets: [] });
  const row = l.rows()[0];
  assert.equal(row.__line, 1);
  assert.ok(!Object.keys(row).includes("__line"), "__line must not enumerate into JSON dumps/spreads");
  assert.ok(!JSON.stringify(row).includes("__line"));
});

test("A6: oversized lines (>256KiB) clamp to __malformed", () => {
  const l = tmpLedger();
  
  const big = '{"pad":"' + "x".repeat(300 * 1024) + '"}';
  fsAppend(l.path, big + "\n");
  const rows = l.rows();
  assert.equal(rows.length, 1);
  assert.match(rows[0].__malformed, /line clamped/);
  assert.equal(rows[0].__line, 1);
});

test("A6: per-kind key allowlist rejects unknown top-level keys", () => {
  assert.throws(() => validateRow({ v: 1, kind: "canonical", type: "intent", ts: "t", content_id: CID, steering_field: "x" }), /unknown key\(s\) for canonical\/intent: steering_field/);
  assert.throws(() => validateRow({ v: 1, kind: "social-state", type: "result", ts: "t", content_id: CID, target: "x", status: "ok", forged_field: 1 }), /unknown key\(s\) for social-state\/result: forged_field/);
  // legit rows still pass
  assert.equal(validateRow({ v: 1, kind: "canonical", type: "intent", ts: "t", content_id: CID, file: "f", title: "T", targets: ["reddit"], firing: ["reddit"] }), true);
  assert.equal(validateRow({ v: 1, kind: "canonical", type: "deposit", ts: "t", content_id: CID, title: "T", tags: [], canonical: { url: "u", kind: "repo" }, deposit_artifact: { path: "p", host: "h", sha256: CID }, canonical_verified: true, platforms: {}, supersedes: null, signature: "f".repeat(128), signature_pubkey: CID, signature_alg: "ed25519", signature_tier: "agent-affirmed", signed_payload_sha256: CID }), true);
});

test("A6: non-object JSON lines are malformed (arrays/scalars rejected)", () => {
  const l = tmpLedger();
  
  fsAppend(l.path, '[1,2,3]\n');
  const rows = l.rows();
  assert.match(rows[0].__malformed, /./);
});

test("A6: tool-appended rows carry key_source + fingerprint allowlisted on deposit", () => {
  // forwards-compat for A2 provenance fields
  assert.equal(validateRow({ v: 1, kind: "canonical", type: "deposit", ts: "t", content_id: CID, key_source: "env-file:600", key_pubkey_fingerprint: "ab".repeat(16), title: "T", tags: [], canonical: { url: "u", kind: "repo" }, deposit_artifact: { path: "p", host: "h", sha256: CID }, canonical_verified: true, platforms: {}, supersedes: null, signature: "f".repeat(128), signature_pubkey: CID, signature_alg: "ed25519", signature_tier: "hardware-key", signed_payload_sha256: CID }), true);
});

test("content_id must be 64-hex (never a content_id-shaped platform digest loophole)", () => {
  assert.throws(() => validateRow({ v: 1, kind: "social-state", type: "result", ts: "t", content_id: "not-hex", target: "x", status: "ok" }), /64-hex/);
});

test("bad result status rejected; simulated allowed for dry runs", () => {
  assert.throws(() => validateRow({ v: 1, kind: "social-state", type: "result", ts: "t", content_id: CID, target: "x", status: "probably" }), /bad result status/);
  assert.equal(validateRow({ v: 1, kind: "social-state", type: "result", ts: "t", content_id: CID, target: "x", status: "simulated" }), true);
});

test("completedTargets separates dry vs live rows", () => {
  const l = tmpLedger();
  l.append({ kind: "social-state", type: "result", ts: "t", content_id: CID, target: "reddit", status: "ok" });
  l.append({ kind: "social-state", type: "result", ts: "t", content_id: CID, target: "fediverse", status: "simulated", dry_run: true });
  assert.deepEqual([...l.completedTargets(CID, { dryRun: false })], ["reddit"]);
  assert.deepEqual([...l.completedTargets(CID, { dryRun: true })], ["fediverse"]);
});

test("scan flags malformed lines for doctor", () => {
  const l = tmpLedger();
  l.append({ kind: "canonical", type: "intent", ts: "t", content_id: CID, file: "f", title: "T", targets: [] });
  appendFileSync(l.path, "{not json\n");
  const s = l.scan();
  assert.equal(s.count, 2);
  assert.equal(s.problems.length, 1);
  assert.match(s.problems[0], /malformed JSON/);
});
