import { test } from "node:test";
import assert from "node:assert/strict";
import { consentGate, liveGate } from "../poster.mjs";
import { loadConfig } from "../lib/config.mjs";

const CID = "d".repeat(64);
const staged = { file: "posts/x.md", sha256: CID, ts: new Date().toISOString(), targets: ["reddit"] };
const ok = { file: "posts/x.md", confirmPrefix: CID.slice(0, 12), contentId: CID, staged };

test("consent gate: exact staged+confirm pass", () => {
  assert.equal(consentGate(ok), true);
});

test("no --confirm => refused (nothing publishes on one human action)", () => {
  assert.throws(() => consentGate({ ...ok, confirmPrefix: undefined }), /consent gate REFUSED/);
});

test("short prefix (<8 hex) => refused", () => {
  assert.throws(() => consentGate({ ...ok, confirmPrefix: "deadbe" }), /8 hex/);
});

test("wrong prefix (typo) => refused - unforgeable by typo", () => {
  assert.throws(() => consentGate({ ...ok, confirmPrefix: "00000000" }), /does not match/);
});

test("no staged manifest => refused (two human actions required)", () => {
  assert.throws(() => consentGate({ ...ok, staged: null }), /run `poster stage` first/);
});

test("staged a different file => refused", () => {
  assert.throws(() => consentGate({ ...ok, staged: { ...staged, file: "posts/other.md" } }), /staged manifest is for/);
});

test("file edited after staging => refused (edit = new hash = new stage)", () => {
  assert.throws(() => consentGate({ ...ok, staged: { ...staged, sha256: "a".repeat(64) } }), /file changed since staging/);
});

test("live gate: this phase refuses (live_enabled false + no approval anchor)", () => {
  const problems = liveGate({ config: loadConfig(), envFile: { env: {}, missing: true, path: "x" }, tier: "hardware-key" });
  assert.ok(problems.some((p) => /live_enabled/.test(p)));
  assert.ok(problems.some((p) => /SEAMS_LIVE_APPROVED/.test(p)));
  assert.ok(problems.some((p) => /signing key/.test(p) || /600/.test(p)));
});

test("live gate: agent-affirmed tier needs explicit extra approval", () => {
  const cfg = { ...loadConfig(), live_enabled: true, signer_pubkey_fingerprints: ["a".repeat(32)] };
  process.env.SEAMS_LIVE_APPROVED = "1";
  try {
    const problems = liveGate({ config: cfg, envFile: { env: { SEAMS_SIGNING_KEY_FILE: "/x/key.pem" }, missing: false, mode: "600", path: "x" }, tier: "agent-affirmed" });
    assert.ok(problems.some((p) => /agent-affirmed/.test(p)), "agent-affirmed must be refused on live");
  } finally { delete process.env.SEAMS_LIVE_APPROVED; }
});

// A2 (sec#1): live agent-affirmed is refused UNCONDITIONALLY - the legacy env is dead.
test("A2: live agent-affirmed refused even with SEAMS_LIVE_ALLOW_AGENT_AFFIRMED=1 (removed channel)", () => {
  const cfg = { ...loadConfig(), live_enabled: true, signer_pubkey_fingerprints: ["a".repeat(32)] };
  process.env.SEAMS_LIVE_APPROVED = "1";
  process.env.SEAMS_LIVE_ALLOW_AGENT_AFFIRMED = "1";
  try {
    const problems = liveGate({ config: cfg, envFile: { env: { SEAMS_SIGNING_KEY_FILE: "/x/key.pem" }, missing: false, mode: "600", path: "x" }, tier: "agent-affirmed" });
    assert.ok(problems.some((p) => /agent-affirmed/.test(p)), "agent-affirmed still refused with the legacy env set");
    assert.ok(problems.some((p) => /removed|no effect/.test(p)), "gate names the dead env");
  } finally { delete process.env.SEAMS_LIVE_APPROVED; delete process.env.SEAMS_LIVE_ALLOW_AGENT_AFFIRMED; }
});

test("A2: live operator tiers pass the tier check; unlisted fingerprint still gates", () => {
  // the P2 allowlist pin (seams-poster-two-phase-confirm-v0) made the shipped config.json's
  // signer_pubkey_fingerprints non-empty, so this row sets the allowlist EMPTY explicitly to keep
  // testing its stated intent: an empty allowlist still gates a live publish.
  const cfg = { ...loadConfig(), live_enabled: true, signer_pubkey_fingerprints: [] };
  process.env.SEAMS_LIVE_APPROVED = "1";
  try {
    const problems = liveGate({ config: cfg, envFile: { env: { SEAMS_SIGNING_KEY_FILE: "/x/key.pem" }, missing: false, mode: "600", path: "x" }, tier: "hardware-key" });
    assert.ok(!problems.some((p) => /tier.*refused|operator tiers/.test(p)), "hardware-key tier itself is not a problem");
    assert.ok(problems.some((p) => /signer_pubkey_fingerprints/.test(p)), "empty allowlist still gates");
  } finally { delete process.env.SEAMS_LIVE_APPROVED; }
});

// B3 (sec#6): ambient SEAMS_SIGNING_KEY_PEM is refused on live; file wins.
test("B3: ambient SEAMS_SIGNING_KEY_PEM is refused on live (env file is the only key surface)", () => {
  const cfg = { ...loadConfig(), live_enabled: true, signer_pubkey_fingerprints: ["a".repeat(32)] };
  process.env.SEAMS_LIVE_APPROVED = "1";
  process.env.SEAMS_SIGNING_KEY_PEM = "FAKEPEM";
  try {
    const problems = liveGate({ config: cfg, envFile: { env: { SEAMS_SIGNING_KEY_FILE: "/x/key.pem" }, missing: false, mode: "600", path: "x" }, tier: "hardware-key" });
    assert.ok(problems.some((p) => /SEAMS_SIGNING_KEY_PEM.*refused/.test(p)));
  } finally { delete process.env.SEAMS_LIVE_APPROVED; delete process.env.SEAMS_SIGNING_KEY_PEM; }
});

// B7: stale staged manifest past TTL is refused by the consent gate.
test("B7: consent gate refuses a staged manifest older than the TTL", () => {
  const old = { ...staged, ts: new Date(Date.now() - 25 * 3600 * 1000).toISOString() };
  assert.throws(() => consentGate({ ...ok, staged: old }), /re-stage and re-review|TTL/);
  const fresh = { ...staged, ts: new Date().toISOString() };
  assert.equal(consentGate({ ...ok, staged: fresh }), true);
});

// B7: staged manifest with an unparseable timestamp is refused.
test("B7: consent gate refuses an unparseable staged timestamp", () => {
  assert.throws(() => consentGate({ ...ok, staged: { ...staged, ts: "garbage" } }), /re-stage/);
});
