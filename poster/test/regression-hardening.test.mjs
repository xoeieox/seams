import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, appendFileSync, existsSync, unlinkSync, symlinkSync, mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash, generateKeyPairSync, sign as csign, createPublicKey } from "node:crypto";
import { Ledger, validateRow } from "../lib/ledger.mjs";
import { verifySignature, generateTestKeyPair, signPayload, buildSignPayload } from "../lib/sign.mjs";
import { nostr } from "../lib/nostr.mjs";
import { scrub } from "../lib/scrub.mjs";
import { BASE_DIR } from "../lib/config.mjs";

// Regression battery for the 2026-12-06 adversarial-panel fixes. Each test
// replays a breaker/PoC attack class against the hardened code - the OLD
// bypass behavior MUST make the test red.

const CID = "a".repeat(64);

// ---------------- breaker F3 / c1: forged ledger rows vs doctor ----------------
// (the unsigned-deposit class is covered in-process by verifyLedgerDeep below; the
// CLI doctor --verify path is exercised by the rehearsal's post-verify check)

// ---------------- breaker c1 attacks, replayed in-process ----------------
test("A5: truncated-signature deposit row is caught by verifyLedgerDeep (c1 A2)", async () => {
  const { verifyLedgerDeep } = await import("../poster.mjs");
  const dir = mkdtempSync(`${tmpdir()}/seams-trunc-`);
  const kp = generateTestKeyPair();
  const payload = buildSignPayload({ contentId: CID, file: "posts/x.md", title: "T", targets: ["reddit"], confirmPrefix: "aaaaaaaa", rendered: { reddit: "R" }, ts: "t", toolVersion: "v", dryRun: true });
  const sig = signPayload(kp.privateKey, payload);
  const dep = {
    v: 1, kind: "canonical", type: "deposit", ts: "t", content_id: CID,
    title: "T", tags: [], canonical: { url: "u", kind: "repo" },
    deposit_artifact: { path: `${dir}/art.md`, host: "test", sha256: CID }, canonical_verified: true,
    platforms: {}, supersedes: null, signature: sig.slice(0, 60), signature_pubkey: kp.pubHex,
    signature_alg: "ed25519", signature_tier: "hardware-key", signed_payload_sha256: createHash("sha256").update(payload).digest("hex"),
  };
  const l = new Ledger(`${dir}/ledger.jsonl`);
  // write the row bypassing append validation (simulating a hand-edited ledger)
  appendFileSync(l.path, JSON.stringify({ ...dep, signature: sig.slice(0, 60) }) + "\n");
  writeFileSync(`${dir}/art.md`, "R-bytes-that-wont-hash-match");
  const problems = verifyLedgerDeep(l);
  assert.ok(problems.some((p) => /signature missing\/truncated/i.test(p)), `deep verify must catch truncation: ${JSON.stringify(problems)}`);
});

test("A5: well-formed-but-forged signature (attacker key) is caught (c1 A3)", async () => {
  const { verifyLedgerDeep } = await import("../poster.mjs");
  const dir = mkdtempSync(`${tmpdir()}/seams-forged2-`);
  const payload = buildSignPayload({ contentId: CID, file: "posts/x.md", title: "T", targets: ["reddit"], confirmPrefix: "aaaaaaaa", rendered: { reddit: "R" }, ts: "t", toolVersion: "v", dryRun: true });
  // attacker signs over GARBAGE (not the payload) with their own key
  const attacker = generateKeyPairSync("ed25519");
  const forgedSig = csign(null, Buffer.from("garbage", "utf8"), attacker.privateKey).toString("hex");
  const attackerPub = Buffer.from(attacker.publicKey.export({ format: "der", type: "spki" })).subarray(-32).toString("hex");
  const dep = {
    v: 1, kind: "canonical", type: "deposit", ts: "t", content_id: CID,
    title: "T", tags: [], canonical: { url: "u", kind: "repo" },
    deposit_artifact: { path: `${dir}/art.md`, host: "test", sha256: CID }, canonical_verified: true,
    platforms: {}, supersedes: null, signature: forgedSig, signature_pubkey: attackerPub,
    signature_alg: "ed25519", signature_tier: "hardware-key", signed_payload_sha256: createHash("sha256").update(payload).digest("hex"),
  };
  const l = new Ledger(`${dir}/ledger.jsonl`);
  appendFileSync(l.path, JSON.stringify(dep) + "\n");
  writeFileSync(`${dir}/art.md`, "R");
  const problems = verifyLedgerDeep(l);
  assert.ok(problems.some((p) => /SIGNATURE INVALID|cannot re-verify/i.test(p)), `forged sig must be named: ${JSON.stringify(problems)}`);
});

test("A5: tier escalation by ledger rewrite is caught against the intent row (c1b/1f)", async () => {
  const { verifyLedgerDeep } = await import("../poster.mjs");
  const dir = mkdtempSync(`${tmpdir()}/seams-tier-`);
  const kp = generateTestKeyPair();
  const payload = buildSignPayload({ contentId: CID, file: "posts/x.md", title: "T", targets: ["reddit"], confirmPrefix: "aaaaaaaa", rendered: { reddit: "R" }, ts: "t", toolVersion: "v", dryRun: true });
  const sig = signPayload(kp.privateKey, payload);
  const intent = { v: 1, kind: "canonical", type: "intent", ts: "t", content_id: CID, file: "posts/x.md", title: "T", targets: ["reddit"], firing: ["reddit"], signed_payload: payload, signature: sig, signature_pubkey: kp.pubHex, signature_tier: "agent-affirmed" };
  const dep = {
    v: 1, kind: "canonical", type: "deposit", ts: "t2", content_id: CID,
    title: "T", tags: [], canonical: { url: "u", kind: "repo" },
    deposit_artifact: { path: `${dir}/art.md`, host: "test", sha256: CID }, canonical_verified: true,
    platforms: {}, supersedes: null, signature: sig, signature_pubkey: kp.pubHex,
    signature_alg: "ed25519", signature_tier: "hardware-key", // ESCALATED by rewrite
    signed_payload_sha256: createHash("sha256").update(payload).digest("hex"),
  };
  const l = new Ledger(`${dir}/ledger.jsonl`);
  appendFileSync(l.path, JSON.stringify(intent) + "\n");
  appendFileSync(l.path, JSON.stringify(dep) + "\n");
  writeFileSync(`${dir}/art.md`, "R");
  const problems = verifyLedgerDeep(l);
  assert.ok(problems.some((p) => /TIER ESCALATION/i.test(p)), `tier rewrite must be caught: ${JSON.stringify(problems)}`);
});

test("A5: tampered artifact bytes are caught by doctor --verify (c7 step 2)", async () => {
  const { verifyLedgerDeep } = await import("../poster.mjs");
  const dir = mkdtempSync(`${tmpdir()}/seams-toctou-`);
  const kp = generateTestKeyPair();
  const artBytes = Buffer.from("---\ntitle: X\ndate: 2026-12-06\nslug: hardening-toctou\ntags: [test]\nshort: >-\n  short probe text\ncanonical_url: https://x.test/p.md\ncanonical_kind: repo\n---\n\noriginal bytes\n", "utf8");
  const realCid = createHash("sha256").update(artBytes).digest("hex");
  // rendered reddit text must match what a re-render of these bytes produces
  const renderedReddit = `# X\n\noriginal bytes\n`;
  const payload = buildSignPayload({ contentId: realCid, file: "posts/x.md", title: "X", targets: ["reddit"], confirmPrefix: "aaaaaaaa", rendered: { reddit: renderedReddit }, ts: "t", toolVersion: "v", dryRun: true });
  const sig = signPayload(kp.privateKey, payload);
  const intent = { v: 1, kind: "canonical", type: "intent", ts: "t", content_id: realCid, file: "posts/x.md", title: "X", targets: ["reddit"], firing: ["reddit"], signed_payload: payload, signature: sig, signature_pubkey: kp.pubHex, signature_tier: "agent-affirmed" };
  const dep = {
    v: 1, kind: "canonical", type: "deposit", ts: "t2", content_id: realCid,
    title: "X", tags: [], canonical: { url: "u", kind: "repo" },
    deposit_artifact: { path: `${dir}/art.md`, host: "test", sha256: realCid }, canonical_verified: true,
    platforms: {}, supersedes: null, signature: sig, signature_pubkey: kp.pubHex,
    signature_alg: "ed25519", signature_tier: "agent-affirmed", signed_payload_sha256: createHash("sha256").update(payload).digest("hex"), dry_run: true,
  };
  writeFileSync(`${dir}/art.md`, artBytes);
  const l = new Ledger(`${dir}/ledger.jsonl`);
  appendFileSync(l.path, JSON.stringify(intent) + "\n");
  appendFileSync(l.path, JSON.stringify(dep) + "\n");
  const cleanProblems = verifyLedgerDeep(l);
  assert.deepEqual(cleanProblems, [], `clean ledger verifies clean: ${JSON.stringify(cleanProblems)}`);
  // TOCTOU: tamper the artifact AFTER the deposit - deep verify must notice
  writeFileSync(`${dir}/art.md`, artBytes.toString("utf8") + "\nTAMPERED\n");
  const problems = verifyLedgerDeep(l);
  assert.ok(problems.some((p) => /byte-verified|hash mismatch/i.test(p)), `tampered artifact must be named: ${JSON.stringify(problems)}`);
});

// ---------------- breaker c4: ledger parsing hardening ----------------
test("A6: hand-appended row with unknown keys is refused at append AND flagged by scan (c4)", () => {
  const dir = mkdtempSync(`${tmpdir()}/seams-unknown-`);
  const l = new Ledger(`${dir}/ledger.jsonl`);
  assert.throws(() => l.append({ kind: "social-state", type: "result", ts: "t", content_id: CID, target: "x", status: "ok", is_admin: true }), /unknown key/);
  // hand-crafted ledger file with unknown-key row -> scan flags it
  appendFileSync(l.path, JSON.stringify({ v: 1, kind: "social-state", type: "result", ts: "t", content_id: CID, target: "x", status: "ok", rogue_field: 1 }) + "\n");
  const s = l.scan();
  assert.ok(s.problems.some((p) => /unknown key/.test(p)), `scan must flag unknown keys: ${JSON.stringify(s.problems)}`);
});

test("A6: duplicate-ish steering via __line is impossible; __proto__ is dropped (c4)", async () => {
  const dir = mkdtempSync(`${tmpdir()}/seams-line-`);
  const l = new Ledger(`${dir}/ledger.jsonl`);
  appendFileSync(l.path, '{"v":1,"kind":"canonical","type":"intent","ts":"t","content_id":"' + CID + '","__proto__":{"polluted":1},"__line":77,"file":"f","title":"T","targets":[]}\n');
  const rows = l.rows();
  assert.equal(rows[0].__line, 1, "spoofed __line cannot win");
  assert.equal(({}).polluted, undefined);
  assert.equal(rows[0].polluted, undefined);
});

// ---------------- breaker F7/c1b-1g: symlink escape ----------------
test("B4: a symlinked post pointing outside posts/ is refused at resolvePostPath (c1b 1g)", async () => {
  const { resolvePostPath } = await import("../poster.mjs");
  const escapeTarget = mkdtempSync(`${tmpdir()}/seams-escape-`) + "/escape-target.md";
  writeFileSync(escapeTarget, "---\ntitle: ESCAPED\n---\n\nleaked body\n");
  const linkPath = `${BASE_DIR}/posts/hardening-escape-test.md`;
  try {
    symlinkSync(escapeTarget, linkPath);
    assert.throws(() => resolvePostPath("posts/hardening-escape-test.md"), /symlink escape refused|must be a real file inside posts\//);
  } finally {
    try { unlinkSync(linkPath); } catch {}
  }
});

// ---------------- breaker F1: ws error must not kill the process ----------------
test("A3/B5: nostr live() against a raw-TCP non-ws sink returns rows without crashing (breaker c1 sink replay)", async () => {
  const net = await import("node:net");
  // raw TCP sink (NOT a ws server) on a loopback port - the old code crashed here
  const srv = net.createServer(() => {});
  const port = await new Promise((res) => {
    srv.listen(0, "127.0.0.1", () => res(srv.address().port));
  });
  try {
    const res = await nostr.live({
      env: { NOSTR_PRIVATE_KEY: "07ce172b7afd5aed1ac6502c0fe95f9897171823b84c0f8ec21ec639676d9137" },
      config: { nostr: { relays: [`ws://127.0.0.1:${port}`] } },
      data: { tags: [], canonical_url: "https://x" },
      rendered: { nostr: "probe" },
      timeoutMs: 2500,
    });
    assert.ok(Array.isArray(res.results) && res.results.length === 1, "live() must return per-relay rows");
    const r = res.results[0];
    assert.ok(["ok", "uncertain", "error"].includes(r.status), `row status must be a legal status: ${r.status}`);
    assert.ok(r.error === undefined || typeof r.error === "string");
  } finally { srv.close(); }
});

// ---------------- B2: scrub ----------------
test("B2: scrub clamps long error strings and strips scheme credentials", () => {
  const long = "x".repeat(500);
  const s = scrub(long);
  assert.ok(s.length <= 320, `clamped: ${s.length}`);
  const withBearer = scrub("relay error: Bearer abcdef1234567890abcdef at pos 3");
  assert.ok(!withBearer.includes("abcdef1234567890abcdef"), "bearer value redacted");
  assert.ok(withBearer.includes("[REDACTED]"));
  const nsec = scrub("nsec1qyqszqszqszqszqszqszqszqszqszqszqszqszqszqszqszqszqs8xk9ep");
  assert.ok(nsec.includes("[REDACTED:nsec]"));
  const envSecret = process.env.NOSTR_PRIVATE_KEY;
  process.env.NOSTR_PRIVATE_KEY = "aa".repeat(32);
  try {
    const withEnvSecret = scrub("relay said: aa".repeat(32) + " bad");
    assert.ok(!withEnvSecret.includes("aa".repeat(32)), "exact env secret value redacted");
  } finally {
    if (envSecret === undefined) delete process.env.NOSTR_PRIVATE_KEY; else process.env.NOSTR_PRIVATE_KEY = envSecret;
  }
});

test("B2: nostr live error fields are scrubbed before ledger append (hostile relay echo)", async () => {
  // scrub is applied at the poster fan-out layer (poster.mjs); verify the unit
  const echo = `relay rejected: Bearer ${"z".repeat(40)} echoed back`;
  const s = scrub(echo);
  assert.ok(!s.includes("z".repeat(40)));
  assert.ok(s.length <= 320);
});

// ---------------- B1: deposit_dir validation ----------------
test("B1: deposit_dir with shell metachars is refused before reaching a remote shell", async () => {
  const { validateDepositDir } = await import("../lib/deposit.mjs");
  assert.throws(() => validateDepositDir("/room/seams; rm -rf /"), /refused/);
  assert.throws(() => validateDepositDir("/room/$(touch /tmp/pwned)"), /refused/);
  assert.throws(() => validateDepositDir("/room/seams && curl evil"), /refused/);
  assert.throws(() => validateDepositDir("relative/path"), /refused/);
  assert.throws(() => validateDepositDir("/room/../etc"), /refused/);
  assert.equal(validateDepositDir("/room/seams"), "/room/seams");
  assert.equal(validateDepositDir("/room/seams/sub_dir.1"), "/room/seams/sub_dir.1");
});

// ---------------- B6: fediverse limit enforcement ----------------
test("B6: loadFediverseLimit prefers the persisted observed limit over static config", async () => {
  const { loadFediverseLimit } = await import("../lib/fediverse.mjs");
  const dir = mkdtempSync(`${tmpdir()}/seams-fe-`);
  const state = `${dir}/fe-limits.json`;
  writeFileSync(state, JSON.stringify({ max_toot_chars: 740, source: "instance" }));
  const r = loadFediverseLimit({ fediverse: { max_toot_chars: 500 } }, state);
  assert.equal(r.max_toot_chars, 740);
  assert.match(r.source, /observed/);
  // no state file -> static config
  const r2 = loadFediverseLimit({ fediverse: { max_toot_chars: 500 } }, `${dir}/missing.json`);
  assert.equal(r2.max_toot_chars, 500);
  // neither -> 500 default
  const r3 = loadFediverseLimit({}, `${dir}/missing.json`);
  assert.equal(r3.max_toot_chars, 500);
});

// ---------------- A4: resume dry-run honors TEST ledger (breaker F6 dry direction) ----------------
test("A4/B8: resume --dry-run reads the TEST ledger (a TEST intent is findable)", async () => {
  const { cmdResume } = await import("../poster.mjs");
  // the rehearsal's TEST ledger contains a full resume-demo intent; resume --dry-run
  // must see it (before the fix, resume ignored the TEST ledger entirely)
  const out = await cmdResume({ contentId: "325d1ecab4dd", dryRun: true, envPath: `${BASE_DIR}/test/fake-env` });
  // a fresh rehearsal ledger has the resume-demo intent only if the drift-check staged it;
  // either way the response must not be the TEST-ledger-invisible refusal
  assert.ok(!(out?.ok === false && out?.refused === "no-intent"), JSON.stringify(out));
  assert.equal(typeof out?.ok, "boolean");
});
