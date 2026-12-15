#!/usr/bin/env node
// seams-poster - compose once, consent-gated publish to Reddit/Fediverse/Nostr,
// pointer-row deposit with signed proof-of-intent.
//
// Spec: 2026-11-24-seams-social-push-spec-glm.md (v2-final) + Erah's signed-consent
// law (2026-12-06): every REAL publish is signed Ed25519 at the confirm stage; the
// deposit row carries signature + tier (hardware-key|launcher|pin|agent-affirmed).
//
// LAWS enforced in code:
//  - consent gate: stage -> confirm (hash-prefix) -> publish -> deposit; two
//    explicit human actions, nothing publishes without both.
//  - NO CRON EVER PUBLISHES: there is no scheduled code path; publishing lives only
//    in `poster publish` (human-invoked). Only `doctor` is timer-safe.
//  - live publishing is additionally fail-closed behind config.live_enabled +
//    SEAMS_LIVE_APPROVED=1 (live venue testing = later gated act per post).
//  - every publish is signed; unsigned publish is structurally impossible
//    (deposit writer refuses rows without a 128-hex signature).
//  - this phase: dry runs write ONLY the TEST ledger (test-ledger.jsonl) and the
//    TEST artifact store (test-artifacts/); the pinned /room/seams/ BRIX path is
//    live-only code, never exercised by a dry run.

import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, statSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve, relative } from "node:path";
import { loadConfig, loadEnvFile, envPermsWarn, BASE_DIR, TOOL_VERSION } from "./lib/config.mjs";
import { parseFrontmatter } from "./lib/frontmatter.mjs";
import { renderAll, RenderError } from "./lib/render.mjs";
import { Ledger } from "./lib/ledger.mjs";
import { lintGate, loadBannedWords } from "./lib/lint.mjs";
import { buildSignPayload, loadPrivateKey, signPayload, verifySignature, verifySignatureDigest, digestOfPayload, pubKeyHex, generateTestKeyPair, validateTier, sha256hex, fingerprintPubkey, LIVE_TIERS } from "./lib/sign.mjs";
import { writeTestArtifact, verifyArtifact, depositArtifactToBrix, buildDepositRow } from "./lib/deposit.mjs";
import { reddit } from "./lib/reddit.mjs";
import { fediverse, loadFediverseLimit } from "./lib/fediverse.mjs";
import { nostr } from "./lib/nostr.mjs";
import { scrub } from "./lib/scrub.mjs";

const ADAPTERS = { reddit, fediverse, nostr };

// ---------- test-isolation hooks (seams-poster-two-phase-confirm-v0 battery) ----------
// The integration rows drive cmdStageConfirm/cmdPublish through a dedicated state root + test
// config so they never touch the shared rehearsal state. Null => the real BASE_DIR/config.json
// (every existing caller is unchanged).
const TEST_HOOKS = { stateRoot: null, configPath: null };
function _setTestHooks({ stateRoot = null, configPath = null } = {}) { TEST_HOOKS.stateRoot = stateRoot; TEST_HOOKS.configPath = configPath; }
function _resetTestHooks() { TEST_HOOKS.stateRoot = null; TEST_HOOKS.configPath = null; }
function rootDir() { return TEST_HOOKS.stateRoot ?? BASE_DIR; }

// ---------- helpers ----------
function sha256File(path) { return createHash("sha256").update(readFileSync(path)).digest("hex"); }
function nowIso() { return new Date().toISOString(); }
function statePath(name) { return `${rootDir()}/state/${name}`; }
function ledgerPath(dryRun) { return dryRun ? `${rootDir()}/test-ledger.jsonl` : `${rootDir()}/ledger.jsonl`; }

function resolvePostPath(p) {
  const abs = resolve(BASE_DIR, p);
  if (!abs.startsWith(`${BASE_DIR}/posts/`)) throw new Error(`post file must live under posts/ (got ${p})`);
  if (!existsSync(abs)) throw new Error(`post file not found: ${p}`);
  // B4 (breaker F7): a symlink INSIDE posts/ can point anywhere on disk; the old
  // prefix check passed because resolve() followed the link to its target. Pin
  // the REAL path: it must itself live under the real posts/ directory.
  const real = realpathSync(abs);
  const postsReal = realpathSync(`${BASE_DIR}/posts`);
  if (!real.startsWith(`${postsReal}/`) || real === postsReal) {
    throw new Error(`post file must be a real file inside posts/ (symlink escape refused: ${p})`);
  }
  return real;
}

// B7 (sec#8): staged manifests have a TTL - stage is a human review act, and a
// stale staging must not silently satisfy the consent gate after config/lint drift.
const STAGED_TTL_MS = 24 * 60 * 60 * 1000; // 24h; stage again after that
function stagedFreshnessWarning(staged) {
  if (!staged?.ts) return null;
  const ageMs = Date.now() - Date.parse(staged.ts);
  if (!Number.isFinite(ageMs)) return "staged manifest has no parseable timestamp - re-stage";
  if (ageMs > STAGED_TTL_MS) {
    return `staged manifest is ${Math.round(ageMs / 3600000)}h old (TTL ${STAGED_TTL_MS / 3600000}h) - re-stage and re-review before publishing`;
  }
  return null;
}

function loadStaged() {
  const p = statePath("staged.json");
  if (!existsSync(p)) return null;
  try {
    const raw = JSON.parse(readFileSync(p, "utf8"));
    const age = raw?.ts ? Date.now() - Date.parse(raw.ts) : null;
    if (Number.isFinite(age) && age > STAGED_TTL_MS) {
      console.error(`WARN: stale staged manifest (age ${Math.round(age / 3600000)}h > ${STAGED_TTL_MS / 3600000}h TTL) - re-run: poster stage (B7 stage-TTL)`);
    }
    return raw;
  } catch { return null; }
}
function writeStaged(m) { mkdirSync(`${BASE_DIR}/state`, { recursive: true }); writeFileSync(statePath("staged.json"), JSON.stringify(m, null, 2) + "\n"); }

function prepare(file) {
  const abs = resolvePostPath(file);
  const bytes = readFileSync(abs);
  const { data, body } = parseFrontmatter(bytes.toString("utf8"));
  const config = loadConfig(TEST_HOOKS.configPath ?? undefined);
  // B6 (cor#F4): the renderer consumes the OBSERVED instance limit when doctor
  // has persisted one (state/fe-limits.json); static config is a fallback only.
  const feLimit = loadFediverseLimit(config, statePath("fe-limits.json"));
  const effConfig = { ...config, fediverse: { ...config.fediverse, max_toot_chars: feLimit.max_toot_chars, limit_source: feLimit.source } };
  const rendered = renderAll({ data, body }, effConfig);
  const contentId = sha256File(abs);
  return { abs, bytes, data, body, config: effConfig, rendered, contentId, feLimit };
}

function targetsFor(config, data, onlyFlag) {
  let targets = config.targets ?? ["reddit", "fediverse", "nostr"];
  if (data.targets) targets = Array.isArray(data.targets) ? data.targets : String(data.targets).split(",").map((s) => s.trim());
  if (onlyFlag) targets = targets.filter((t) => onlyFlag.includes(t));
  return targets.filter((t) => ADAPTERS[t]);
}

function redactWireCalls(wireCalls) {
  return JSON.parse(JSON.stringify(wireCalls)); // already redacted at plan time
}

// ---------- consent gate (spec §5) ----------
function consentGate({ file, confirmPrefix, contentId, staged }) {
  const fail = (m) => { throw new Error(`consent gate REFUSED: ${m}`); };
  if (!confirmPrefix) fail("publish requires --confirm <sha256-prefix(8+)> typed by the operator after reviewing `poster stage` output");
  if (!/^[0-9a-f]{8,64}$/i.test(confirmPrefix)) fail("--confirm must be >= 8 hex chars of the staged sha256");
  if (!staged) fail("no staged manifest - run `poster stage` first (consent requires two human actions: stage, then confirm)");
  if (staged.file !== file) fail(`staged manifest is for ${staged.file}, not ${file} - stage the file you mean to publish`);
  if (staged.sha256 !== contentId) fail("file changed since staging (hash mismatch) - re-stage and re-review");
  const stale = stagedFreshnessWarning(staged);
  if (stale) fail(stale); // B7: consent freshness has a TTL
  if (!contentId.toLowerCase().startsWith(confirmPrefix.toLowerCase())) fail(`--confirm prefix does not match this file's sha256 (${contentId.slice(0, 16)}...)`);
  return true;
}

// ---------- live gate (this phase: live is fail-closed by default) ----------
// A2 (Erah-law compliance, parent adjudication): live is restricted to operator
// tiers hardware-key|launcher|pin. agent-affirmed is refused on live
// unconditionally (SEAMS_LIVE_ALLOW_AGENT_AFFIRMED is REMOVED - the env is dead).
// The signing key must come from the operator's env FILE (SEAMS_SIGNING_KEY_FILE
// in the --env file): an ambient process-env PEM is an agent-controllable
// surface and is refused on live (B3).
function liveGate({ config, envFile, tier, launcherBundle }) {
  const problems = [];
  if (config.live_enabled !== true) problems.push("config.live_enabled is not true (this phase: false)");
  if (process.env.SEAMS_LIVE_APPROVED !== "1") problems.push("SEAMS_LIVE_APPROVED!=1 (Erah's per-run live-approval anchor for the gated venue test)");
  const perms = envPermsWarn(envFile);
  if (perms.length) problems.push(...perms);
  if (launcherBundle) {
    // Two-phase launcher path (seams-poster-two-phase-confirm-v0): the tier/key_source/alg come
    // from the launcher's returned fields (structural checks). The fingerprint PIN is enforced at
    // verify-before-fire (verifyLauncherBundle), which writes the B4 refusal row - the gate does not
    // double-enforce it here, so an unpinned key dies LOUD at the verify boundary with a row.
    if (launcherBundle.signature_tier !== "hardware-key") problems.push(`launcher bundle signature_tier ${JSON.stringify(launcherBundle.signature_tier)} refused - the hardware ceremony tier is hardware-key`);
    if (launcherBundle.key_source !== "launcher-touch") problems.push(`launcher bundle key_source ${JSON.stringify(launcherBundle.key_source)} refused - hardware-key tier may ONLY be asserted when key_source=launcher-touch`);
    if (launcherBundle.signature_alg !== "ed25519") problems.push(`launcher bundle signature_alg ${JSON.stringify(launcherBundle.signature_alg)} refused - the ceremony alg is ed25519`);
    if (process.env.SEAMS_LIVE_ALLOW_AGENT_AFFIRMED === "1") problems.push("SEAMS_LIVE_ALLOW_AGENT_AFFIRMED is set but that channel was removed (A2): live agent-affirmed is refused unconditionally - unset the env; it has no effect");
    return problems;
  }
  if (!tier) problems.push(`no signing tier given (--tier ${LIVE_TIERS.join("|")})`);
  else if (!LIVE_TIERS.includes(tier)) problems.push(`live tier ${JSON.stringify(tier)} refused - live is restricted to operator tiers ${LIVE_TIERS.join("|")} (agent-affirmed is a dry-run-only consent tier; the SEAMS_LIVE_ALLOW_AGENT_AFFIRMED channel was removed per A2 hardening)`);
  else if (process.env.SEAMS_LIVE_ALLOW_AGENT_AFFIRMED === "1") problems.push("SEAMS_LIVE_ALLOW_AGENT_AFFIRMED is set but that channel was removed (A2): live agent-affirmed is refused unconditionally - unset the env; it has no effect");
  // key source: the chmod-600 operator env FILE only. Ambient PEM (process env)
  // is agent-controllable and refused on live (B3 / sec#6).
  if (process.env.SEAMS_SIGNING_KEY_PEM) problems.push("SEAMS_SIGNING_KEY_PEM in the process environment is refused on live (B3): put the key path in the env file as SEAMS_SIGNING_KEY_FILE (chmod 600) - ambient PEM is an agent-controllable surface");
  const fileKey = envFile.env.SEAMS_SIGNING_KEY_FILE ?? process.env.SEAMS_SIGNING_KEY_FILE;
  if (!fileKey) problems.push("no Ed25519 signing key from the env file (SEAMS_SIGNING_KEY_FILE) - an unsigned publish is refused, fail closed");
  // pubkey fingerprint allowlist (sec#8/B): live refuses unlisted signer keys.
  const allow = config.signer_pubkey_fingerprints;
  if (!Array.isArray(allow) || allow.length === 0) problems.push("config.signer_pubkey_fingerprints is empty - live requires a pinned operator key fingerprint allowlist in config.json");
  return problems;
}

// ---------- stage ----------
function cmdStage({ file }) {
  const { data, body, config, rendered, contentId } = prepare(file);
  const rel = relative(BASE_DIR, resolvePostPath(file));
  const targets = targetsFor(config, data);
  const lint = lintGate({ config, baseDir: BASE_DIR, texts: { canonical: body, ...rendered }, stage: "stage" });
  console.log(`stage ${rel}`);
  console.log(`content_id (sha256): ${contentId}`);
  console.log(`targets: ${targets.join(", ")}`);
  console.log(`relays: ${(config.nostr?.relays ?? []).join(", ")}`);
  console.log(`canonical: ${data.canonical_kind} ${data.canonical_url}`);
  console.log(`lint: ${lint.status}${lint.note ? ` - ${lint.note}` : ""}`);
  for (const t of targets) {
    console.log(`\n----- ${t.toUpperCase()} receives (exact text) -----\n${rendered[t]}`);
  }
  writeStaged({ file: rel, sha256: contentId, ts: nowIso(), targets, rendered_sha256: Object.fromEntries(targets.map((t) => [t, sha256hex(rendered[t])])) });
  console.log(`\nstaged -> run: poster publish ${rel} --confirm ${contentId.slice(0, 12)}`);
  return { contentId };
}

// ---------- stage-confirm (two-phase confirm, P1) ----------
// The freeze act: after `stage`, the operator runs `stage-confirm` to FREEZE the canonical payload
// (content_id + venue hashes + consent + ts) and EMIT the handoff bundle for the launcher. The
// bundle is the launcher's validateSignBundle input contract (eom/launcher/hwkey-sign-core.mjs on
// the sibling branch): {payload_b64, content_id, declared_digest, pubkey_hex, pinned_fingerprint,
// serial?, display?}. The launcher re-hashes the received bytes ITSELF, displays digest+fingerprint,
// Erah touches, the on-device Ed25519 signature returns over the RAW DIGEST, and
// `publish --from-launcher` verifies it over the frozen bytes before any fire. The freeze is
// immutable: the signature is bound to these exact bytes (mutating the payload breaks the verify).
function cmdStageConfirm({ file }) {
  const { data, body, config, rendered, contentId } = prepare(file);
  const rel = relative(BASE_DIR, resolvePostPath(file));
  const staged = loadStaged();
  const fail = (m) => { throw new Error(`stage-confirm REFUSED: ${m}`); };
  if (!staged) fail("no staged manifest - run `poster stage` first (stage-confirm is the freeze act after stage)");
  if (staged.file !== rel) fail(`staged manifest is for ${staged.file}, not ${rel} - stage the file you mean to freeze`);
  if (staged.sha256 !== contentId) fail("file changed since staging (hash mismatch) - re-stage and re-review");
  const stale = stagedFreshnessWarning(staged);
  if (stale) fail(stale);
  const targets = targetsFor(config, data);
  const lint = lintGate({ config, baseDir: BASE_DIR, texts: { canonical: body, ...rendered }, stage: "stage-confirm" });
  if (!lint.ok) fail(`lint REFUSED: ${lint.note}`);
  // the confirm prefix the operator will type at publish (stage prints this exact prefix)
  const confirmPrefix = contentId.slice(0, 12);
  const ts = nowIso();
  // FREEZE the canonical payload (the exact bytes the launcher signs the digest of)
  const payload = buildSignPayload({ contentId, file: rel, title: data.title, targets, confirmPrefix, rendered, ts, toolVersion: TOOL_VERSION, dryRun: false });
  const digest = digestOfPayload(payload); // raw 32 digest bytes, hex
  const payload_b64 = Buffer.from(payload, "utf8").toString("base64");
  // the pinned hardware key material (config; cross-validated at load by validateConfig)
  const pubkey_hex = config.hardware_signer_pubkey_hex;
  if (typeof pubkey_hex !== "string" || !/^[0-9a-f]{64}$/.test(pubkey_hex)) fail("config.hardware_signer_pubkey_hex missing/malformed - the pinned hardware pubkey is required to emit the handoff bundle");
  const pinned_fingerprint = fingerprintPubkey(pubkey_hex);
  const allow = config.signer_pubkey_fingerprints;
  if (!Array.isArray(allow) || !allow.includes(pinned_fingerprint)) fail(`hardware pubkey fingerprint ${pinned_fingerprint} is not pinned in config.signer_pubkey_fingerprints - pin the operator key before the ceremony`);
  const serial = config.hardware_signer_serial;
  const hasSerial = typeof serial === "string" && /^[0-9]{4,12}$/.test(serial);
  const rendered_sha256 = Object.fromEntries(targets.map((t) => [t, sha256hex(rendered[t])]));
  const bundle = {
    payload_b64, content_id: contentId, declared_digest: digest, pubkey_hex, pinned_fingerprint,
    ...(hasSerial ? { serial } : {}),
    display: { content_id: contentId.slice(0, 12), digest: digest.slice(0, 12), fingerprint: pinned_fingerprint },
  };
  const frozen = {
    v: 1, file: rel, content_id: contentId, sha256: contentId, digest, payload, payload_b64,
    targets, rendered_sha256, confirm_prefix: confirmPrefix, ts, tool_version: TOOL_VERSION,
    pubkey_hex, pinned_fingerprint, ...(hasSerial ? { serial } : {}), bundle,
  };
  mkdirSync(`${rootDir()}/state`, { recursive: true });
  writeFileSync(statePath("frozen.json"), JSON.stringify(frozen, null, 2) + "\n");
  writeFileSync(statePath("handoff-bundle.json"), JSON.stringify(bundle, null, 2) + "\n");
  console.log(`stage-confirm ${rel}`);
  console.log(`frozen content_id: ${contentId}`);
  console.log(`frozen digest (sha256 of the canonical payload - the raw 32 bytes the key signs): ${digest}`);
  console.log(`pinned hardware fingerprint: ${pinned_fingerprint}`);
  console.log(`\n----- HANDOFF BUNDLE (give this to the launcher; it re-hashes the bytes itself) -----\n${JSON.stringify(bundle, null, 2)}`);
  console.log(`\nfrozen -> state/frozen.json | bundle -> state/handoff-bundle.json`);
  console.log(`after the launcher touch ceremony returns its signature, run: poster publish ${rel} --confirm ${confirmPrefix} --from-launcher <returned-fields.json>`);
  return { contentId, digest, frozen, bundle };
}

// ---------- normalize the launcher's returned fields ----------
// submit-publish accepts the ceremony's returned fields. The accept file is EITHER the poster-shaped
// closed set {signature, signature_pubkey, signature_alg, signature_tier, key_source,
// key_pubkey_fingerprint} OR the raw launcher response body (whose `record` carries signature_hex /
// pubkey_hex / pubkey_fingerprint); the raw body is mapped to the poster-shaped fields here.
function normalizeLauncherReturn(raw) {
  if (raw && typeof raw === "object" && raw.record && typeof raw.record === "object") {
    const rec = raw.record;
    return {
      signature: rec.signature_hex,
      signature_pubkey: rec.pubkey_hex,
      signature_alg: "ed25519",
      signature_tier: "hardware-key",
      key_source: "launcher-touch",
      key_pubkey_fingerprint: rec.pubkey_fingerprint,
    };
  }
  return {
    signature: raw?.signature,
    signature_pubkey: raw?.signature_pubkey,
    signature_alg: raw?.signature_alg,
    signature_tier: raw?.signature_tier,
    key_source: raw?.key_source,
    key_pubkey_fingerprint: raw?.key_pubkey_fingerprint,
  };
}

// ---------- verify-before-fire (two-phase confirm, P1) ----------
// submit-publish's verify half: accept the launcher's returned fields, verify the signature over
// the FROZEN bytes (THE DIGEST SEAM - the signature is over the raw 32 digest bytes, NOT the payload
// string) against the PINNED fingerprint, BEFORE any fire. Mismatch = fail-closed refusal row (B4);
// the fire never half-happens. Returns {ok:true, ...} on pass, {ok:false, refused, refusalName,
// reason} on refusal (and writes the refusal row to the ledger).
function verifyLauncherBundle({ config, frozen, accept, contentId, rendered, targets, staged, confirmPrefix, ledger, dryRun = false }) {
  const refuse = (refusalName, reason) => {
    const row = {
      kind: "canonical", type: "refusal", ts: nowIso(), content_id: contentId,
      file: frozen?.file ?? null, reason, stage: "verify-before-fire",
      signature_pubkey: typeof accept?.signature_pubkey === "string" ? accept.signature_pubkey : null,
      key_pubkey_fingerprint: typeof accept?.key_pubkey_fingerprint === "string" ? accept.key_pubkey_fingerprint : null,
      digest: typeof frozen?.digest === "string" ? frozen.digest : null,
      ...(dryRun ? { dry_run: true } : {}),
    };
    if (ledger) ledger.append(row);
    return { ok: false, refused: "verify-before-fire", refusalName, reason };
  };
  // 1. the accept file's closed set + honesty law (P3-fold): hardware-key tier ONLY when
  //    key_source=launcher-touch; the ceremony alg is ed25519; the ceremony tier is hardware-key.
  if (!accept || typeof accept !== "object") return refuse("accept-missing", "no launcher return fields accepted (expected {signature, signature_pubkey, signature_alg, signature_tier, key_source, key_pubkey_fingerprint})");
  if (accept.signature_alg !== "ed25519") return refuse("alg-not-ed25519", `launcher return signature_alg ${JSON.stringify(accept.signature_alg)} refused - the ceremony alg is ed25519`);
  if (accept.signature_tier !== "hardware-key") return refuse("tier-not-hardware-key", `launcher return signature_tier ${JSON.stringify(accept.signature_tier)} refused - the hardware ceremony tier is hardware-key`);
  if (accept.key_source !== "launcher-touch") return refuse("key-source-not-launcher-touch", `launcher return key_source ${JSON.stringify(accept.key_source)} refused - hardware-key tier may ONLY be asserted when key_source=launcher-touch (the tier-declared-not-proven finding, made structural)`);
  if (typeof accept.signature !== "string" || !/^[0-9a-f]{128}$/.test(accept.signature)) return refuse("signature-malformed", "launcher return signature is not 128-hex");
  if (typeof accept.signature_pubkey !== "string" || !/^[0-9a-f]{64}$/.test(accept.signature_pubkey)) return refuse("pubkey-malformed", "launcher return signature_pubkey is not 64-hex");
  // 2. the frozen state must exist and bind this content
  if (!frozen || typeof frozen !== "object") return refuse("frozen-missing", "no frozen payload - run `poster stage-confirm` before submit-publish");
  if (frozen.content_id !== contentId) return refuse("content-id-divergence", `frozen payload content_id ${frozen.content_id} != the file's ${contentId} - the freeze is for a different post`);
  // 3. the typed confirm must match the frozen payload's consent prefix (the freeze binds it)
  if (frozen.confirm_prefix !== confirmPrefix) return refuse("confirm-prefix-divergence", `typed --confirm ${confirmPrefix} != the frozen payload's confirm_prefix ${frozen.confirm_prefix} - confirm the exact payload the launcher signed`);
  // 4. A1 consent-to-bytes: the signed venue hashes == the bytes about to fire == the staged hashes
  try {
    assertRenderedMatchesSignedAndStaged({ signedPayload: frozen.payload, rendered, targets, staged, dryRun });
  } catch (e) {
    return refuse("consent-to-bytes", e.message);
  }
  // 5. THE DIGEST SEAM: digest = sha256(frozen payload); the signature verifies over the RAW DIGEST
  //    BYTES (not the payload string). A payload-string signature would fail here.
  const digest = digestOfPayload(frozen.payload);
  if (digest !== frozen.digest) return refuse("digest-mismatch", `frozen payload re-hash ${digest} != the frozen digest ${frozen.digest} - the frozen bytes moved`);
  if (!verifySignatureDigest(accept.signature_pubkey, digest, accept.signature)) return refuse("signature-invalid-over-digest", "the signature does NOT verify over the raw 32 digest bytes of the frozen payload - forged, tampered, or signed over the wrong bytes");
  // 6. the fingerprint pin: the accept's fingerprint agrees with its own pubkey AND is pinned in config
  const fp = fingerprintPubkey(accept.signature_pubkey);
  if (!fp) return refuse("pubkey-malformed", "fingerprint derivation failed");
  if (fp !== accept.key_pubkey_fingerprint) return refuse("fingerprint-self-mismatch", `the accept's key_pubkey_fingerprint ${accept.key_pubkey_fingerprint} != the fingerprint derived from its own pubkey ${fp}`);
  const allow = config.signer_pubkey_fingerprints;
  if (!Array.isArray(allow) || !allow.includes(fp)) return refuse("fingerprint-unpinned", `signer pubkey fingerprint ${fp} is NOT in config.signer_pubkey_fingerprints - live refuses unlisted keys (the P2 allowlist pin)`);
  // 7. PASS
  return {
    ok: true, signature: accept.signature, pubHex: accept.signature_pubkey,
    tier: "hardware-key", keySource: "launcher-touch", keyFingerprint: fp,
    signedPayload: frozen.payload, ts: frozen.ts, digest,
  };
}

/**
 * A1 CONSENT-TO-BYTES BINDING (sec#1 / cor#F1): the signed payload's venue
 * hashes must equal (a) what the staged manifest recorded at review time and
 * (b) the bytes that are about to fire. Refuse on ANY drift - re-stage.
 * Used by publish before the intent row; signedPayload.venues is the truth.
 */
function assertRenderedMatchesSignedAndStaged({ signedPayload, rendered, targets, staged, dryRun }) {
  let payloadVenues;
  try { payloadVenues = JSON.parse(signedPayload).venues; } catch { throw new Error("consent-to-bytes: signed payload unreadable - aborting before any fire"); }
  const drift = [];
  for (const t of targets) {
    const fired = sha256hex(rendered[t]);
    if (payloadVenues[t] !== fired) drift.push(`${t}: signed venue hash != bytes about to fire`);
    // staged-hash agreement is enforced in BOTH modes: a dry run rehearses the
    // exact consent flow, so what the operator reviewed at stage must equal what
    // the dry run would fire (drift = re-stage, always).
    const stagedHash = staged?.rendered_sha256?.[t];
    if (stagedHash && stagedHash !== fired) drift.push(`${t}: rendered text changed since staging - re-stage`);
    if (stagedHash && stagedHash !== payloadVenues[t]) drift.push(`${t}: signed venue hash != staged rendered_sha256`);
  }
  // A partial fan-out (--only / resume subset) fires a SUBSET of the signed
  // venues: extra signed venues are fine (the signature covered more than we
  // fired), a signed venue MISSING for a fired target is drift.
  for (const t of targets) if (!(t in payloadVenues)) drift.push(`${t}: signed payload has no venue hash for a target about to fire`);
  if (drift.length) {
    throw new Error(`CONSENT-TO-BYTES REFUSED (rendered text drift between stage/sign/wire):\n  - ${drift.join("\n  - ")}\nNothing fired. Re-run: poster stage, review, then publish with the new confirm prefix.`);
  }
}

// ---------- publish ----------
async function cmdPublish({ file, confirmPrefix, dryRun, only, tier, envPath, quiet, resumeFrom, forcedTargets, fromLauncher }) {
  const log = quiet ? () => {} : (...a) => console.log(...a);
  const { abs, bytes, data, body, config, rendered, contentId } = prepare(file);
  const rel = relative(BASE_DIR, abs);
  const staged = loadStaged();

  // 1. consent gate (both modes): stage -> confirm
  consentGate({ file: rel, confirmPrefix, contentId, staged });
  log("consent gate: PASS (staged hash == file hash == --confirm prefix)");

  // 2. live gate (live mode only): this phase fail-closed by default.
  // Two-phase confirm: --from-launcher carries the launcher's returned fields; the live gate takes
  // their structural tier/key_source/alg, and verify-before-fire does the cryptographic verify.
  const envFile = loadEnvFile(envPath);
  let launcherAccept = null;
  if (fromLauncher) {
    if (dryRun) throw new Error("submit-publish (--from-launcher) is a LIVE path - the hardware ceremony produces a live signature; a dry run signs with a throwaway test key");
    if (resumeFrom) throw new Error("submit-publish (--from-launcher) and resume are mutually exclusive - a resume reuses the intent row's persisted signature, it does not accept a new one");
    let raw;
    try { raw = JSON.parse(readFileSync(resolve(process.cwd(), fromLauncher), "utf8")); }
    catch (e) { throw new Error(`submit-publish refused: the --from-launcher file is unreadable JSON (${e.message})`); }
    launcherAccept = normalizeLauncherReturn(raw);
  }
  const effTier = dryRun ? "agent-affirmed" : tier;
  if (!dryRun) {
    const problems = liveGate({ config, envFile, tier: effTier, launcherBundle: launcherAccept });
    if (problems.length) {
      console.error("LIVE PUBLISH REFUSED (fail closed):");
      for (const p of problems) console.error(`  - ${p}`);
      console.error("Live venue testing is a gated act: anchor deposit + Erah consent per post. Use --dry-run for rehearsal.");
      return { ok: false, refused: "live-gate", problems };
    }
  }

  // 3. banned-words lint hook (fail-closed when list non-empty)
  const lint = lintGate({ config, baseDir: BASE_DIR, texts: { canonical: body, ...rendered }, stage: "publish" });
  if (!lint.ok) { console.error(`lint REFUSED: ${lint.note}`); return { ok: false, refused: "lint", hits: lint.hits }; }
  log(`lint: ${lint.status}`);

  // A1 (cor#F1 fix-c): resume target list = intent.targets ONLY. data.targets and
  // --only must not steer a resume (the intent row is the consented target list).
  let targets;
  if (resumeFrom) {
    targets = forcedTargets; // computed by cmdResume from the persisted intent row
  } else {
    targets = targetsFor(config, data, only);
  }
  const ledger = new Ledger(ledgerPath(dryRun));

  // 4. idempotency (ledger is the check). Rules: ok/simulated = done; uncertain =
  // never auto-retried (WARN for the operator); error/skipped may re-plan on an
  // operator-invoked publish/resume (every attempt lands a visible row).
  const status = latestStatusMap(ledger, contentId, dryRun);
  const isDone = (t) => t === "nostr" ? status.nostrAny === "done" : status[t] === "ok" || status[t] === "simulated";
  const isBlocked = (t) => isDone(t) || (t === "nostr" ? status.nostrAny === "uncertain" : status[t] === "uncertain");
  const fire = targets.filter((t) => !isBlocked(t));
  for (const t of targets) if (t === "nostr" ? status.nostrAny === "uncertain" : status[t] === "uncertain")
    console.log(`WARN: ${t} is uncertain from an earlier attempt - never auto-retried; inspect the platform, then \`poster resume\` if you want it re-fired`);
  if (!fire.length && ledger.hasDeposit(contentId, { dryRun })) {
    log(`no-op: content ${contentId.slice(0, 12)} already has ok rows for [${targets.join(", ")}] and a deposit row`);
    return { ok: true, noop: true, contentId };
  }

  // 5. SIGNING at confirm stage (Erah law 2026-12-06) - before anything fires.
  // A1 (cor#F2): a RESUME never signs anything new - it reuses the intent row's
  // persisted signed payload + signature verbatim (consent is not re-authored).
  let ts, signedPayload, signature, pubHex, effTierFinal, keyObj = null, keySource, keyFingerprint;
  if (resumeFrom) {
    const ip = resumeFrom.payload;
    if (!ip || !ip.signed_payload || !ip.signature) {
      throw new Error("resume refused: the intent row carries no persisted signed payload (consent was consumed with an older tool version) - a changed target set is a NEW stage+publish (A1/cor#F2)");
    }
    signedPayload = ip.signed_payload;
    signature = ip.signature;
    pubHex = ip.signature_pubkey;
    effTierFinal = ip.signature_tier;
    ts = ip.ts;
    // signature must still verify against the persisted payload bytes. A launcher-touch row's
    // signature is over the RAW DIGEST (the digest seam), so it verifies over the digest; a PEM
    // row's signature is over the payload string and verifies over the payload string.
    const resumeIsLauncher = ip.key_source === "launcher-touch";
    const resumeOk = resumeIsLauncher
      ? verifySignatureDigest(pubHex, digestOfPayload(signedPayload), signature)
      : verifySignature(pubHex, signedPayload, signature);
    if (!resumeOk) {
      throw new Error("resume refused: persisted signed payload does NOT verify against its own signature - ledger integrity problem; run doctor --verify");
    }
    if (dryRun !== !!ip.dry_run) {
      throw new Error(`resume refused: intent row dry_run=${!!ip.dry_run} does not match this resume's mode`);
    }
    // payload must bind this content + these targets (self-consistency, A1):
    // every target being fired now must have been in the signed target list (a
    // subset re-fire of already-consented venues is fine; ADDING one is not).
    let pv;
    try { pv = JSON.parse(signedPayload); } catch { throw new Error("resume refused: persisted payload unreadable"); }
    if (pv.content_id !== contentId) throw new Error("resume refused: persisted payload content_id mismatch");
    const signedTargets = new Set(pv.targets ?? []);
    const rogue = targets.filter((t) => !signedTargets.has(t));
    if (rogue.length) {
      throw new Error(`resume refused: fired targets [${rogue.join(",")}] are not in the signed payload's targets [${(pv.targets ?? []).join(",")}] (A1)`);
    }
    // A1 (cor#F1): even a resume re-checks that the bytes about to fire match the
    // signed venue hashes AND the staged rendered hashes.
    assertRenderedMatchesSignedAndStaged({ signedPayload, rendered, targets, staged, dryRun });
    keySource = "reused-intent-payload";
    keyFingerprint = fingerprintPubkey(pubHex);
    log(`resume: reusing intent row's signed payload (payload_sha=${sha256hex(signedPayload).slice(0, 16)}... sig verifies)`);
  } else if (dryRun) {
    // dry run: throwaway test key, agent-affirmed tier (unchanged - the PEM sign half is a
    // dry-run/test facility; it may NOT produce a live row).
    ts = nowIso();
    signedPayload = buildSignPayload({ contentId, file: rel, title: data.title, targets, confirmPrefix, rendered, ts, toolVersion: TOOL_VERSION, dryRun });
    const kp = generateTestKeyPair();
    keyObj = kp.privateKey; pubHex = kp.pubHex;
    effTierFinal = validateTier("agent-affirmed", { dryRun: true });
    keySource = "throwaway-test-key";
    keyFingerprint = fingerprintPubkey(pubHex);
    const signature2 = signPayload(keyObj, signedPayload);
    if (!verifySignature(pubHex, signedPayload, signature2)) throw new Error("signing: self-verification failed - aborting before any write");
    signature = signature2;
    // A1 (cor#F1 fix-a): before any fire - signed venues == staged rendered hashes == bytes about to fire.
    assertRenderedMatchesSignedAndStaged({ signedPayload, rendered, targets, staged, dryRun });
  } else if (launcherAccept) {
    // LIVE two-phase path: verify the launcher's return over the FROZEN bytes BEFORE any fire.
    // THE DIGEST SEAM: the signature is over the raw 32 digest bytes of the frozen payload, not the
    // payload string. Mismatch = fail-closed refusal row (B4); the fire never half-happens.
    const frozenPath = statePath("frozen.json");
    if (!existsSync(frozenPath)) throw new Error("submit-publish refused: no frozen payload - run `poster stage-confirm` before publish --from-launcher");
    const frozen = JSON.parse(readFileSync(frozenPath, "utf8"));
    const v = verifyLauncherBundle({ config, frozen, accept: launcherAccept, contentId, rendered, targets, staged, confirmPrefix, ledger, dryRun: false });
    if (!v.ok) {
      console.error(`VERIFY-BEFORE-FIRE REFUSED (fail closed): ${v.reason}`);
      console.error("Nothing fired; the refusal row is on the ledger. Re-run: stage-confirm -> launcher touch -> publish --from-launcher with the returned fields.");
      return { ok: false, refused: "verify-before-fire", reason: v.reason, refusalName: v.refusalName };
    }
    ts = v.ts; signedPayload = v.signedPayload; signature = v.signature; pubHex = v.pubHex;
    effTierFinal = v.tier; keySource = v.keySource; keyFingerprint = v.keyFingerprint;
    log(`verify-before-fire: PASS (digest seam) tier=${effTierFinal} pubkey=${pubHex.slice(0, 16)}... payload_sha=${sha256hex(signedPayload).slice(0, 16)}... fingerprint=${keyFingerprint}`);
  } else {
    // LIVE without the launcher bundle: the PEM sign half is a dry-run/test facility and may NOT
    // produce a live row (the tier-declared-not-proven finding, made structural). Live requires the
    // two-phase ceremony. B4: write a refusal row and stop; the fire never half-happens.
    const reason = "live publish requires the two-phase launcher ceremony: stage-confirm -> launcher touch -> publish --from-launcher <returned-fields>. The PEM sign half is a dry-run/test facility; it may NOT produce a live row.";
    ledger.append({ kind: "canonical", type: "refusal", ts: nowIso(), content_id: contentId, file: rel, reason, stage: "two-phase-required", signature_pubkey: null, key_pubkey_fingerprint: null, digest: null });
    console.error(`LIVE PUBLISH REFUSED (fail closed): ${reason}`);
    return { ok: false, refused: "two-phase-required", reason };
  }
  log(`signed proof-of-intent: ed25519 tier=${effTierFinal} pubkey=${pubHex.slice(0, 16)}... payload_sha=${sha256hex(signedPayload).slice(0, 16)}...`);

  // 6. intent row BEFORE firing (journal discipline). Carries the FULL planned
  // target list (spec §4) + the PERSISTED signed payload+signature (A1/cor#F2:
  // resume reuses consent, never re-signs).
  ledger.append({ kind: "canonical", type: "intent", ts, content_id: contentId, file: rel, title: data.title, targets, firing: fire,
    signed_payload: signedPayload, signature, signature_pubkey: pubHex, signature_tier: effTierFinal,
    key_source: resumeFrom ? "reused-intent-payload" : keySource, key_pubkey_fingerprint: keyFingerprint,
    ...(dryRun ? { dry_run: true } : {}) });
  log(`ledger: intent row appended (${dryRun ? "TEST ledger" : "live ledger"})`);

  // 7. fan-out - parallel, per-target result rows appended as each completes.
  // A3 DEPOSIT-ALWAYS-LANDS: every adapter path is exception-wrapped so NO throw
  // can abort the process before the deposit attempt. Adapter errors become
  // result rows (uncertain for unknown crashes, error for named failures).
  const attempt = ledger.rows().filter((r) => r.type === "result" && r.content_id === contentId).length + 1;
  const resultsByTarget = {};
  const tasks = fire.map(async (t) => {
    const ctx = { env: envFile.env, config, data, rendered, dryRun };
    let row = null; // the ledger row(s); null = adapter already appended its own
    try {
      if (dryRun && t === "nostr") {
        const plan = await nostr.plan({ ...ctx, secretKeyOverride: throwawayNostrSk() });
        if (plan.skipped || plan.error) {
          row = { target: t, status: plan.skipped ? "skipped" : "error", error: scrub(plan.skipped ?? plan.error) };
        } else {
          console.log(`\n===== WIRE CALLS THAT WOULD FIRE [nostr] =====\n${JSON.stringify(redactWireCalls(plan.wireCalls), null, 2)}`);
          for (const w of plan.wireCalls) { // per-relay rows, mirroring live failure data
            ledger.append({ kind: "social-state", type: "result", ts: nowIso(), content_id: contentId, attempt,
              target: `nostr:${w.url}`, status: "simulated", event_id: plan.event?.id ?? null, dry_run: true });
          }
          resultsByTarget[t] = { status: "simulated", relays: plan.wireCalls.map((w) => w.url) };
          log(`result: nostr -> simulated x${plan.wireCalls.length} relays (throwaway-key event id ${plan.event?.id?.slice(0, 12)}...)`);
          return;
        }
      } else if (dryRun) {
        const plan = await ADAPTERS[t].plan(ctx);
        if (plan.skipped) row = { target: t, status: "skipped", error: scrub(plan.skipped) };
        else if (plan.error) row = { target: t, status: "error", error: scrub(plan.error) };
        else {
          console.log(`\n===== WIRE CALLS THAT WOULD FIRE [${t}] =====\n${JSON.stringify(redactWireCalls(plan.wireCalls), null, 2)}`);
          row = { target: t, status: "simulated", wire_call_count: plan.wireCalls.length };
          if (t === "reddit") row.subreddit = data.subreddit || config.reddit?.default_subreddit;
        }
      } else {
        const res = await ADAPTERS[t].live(ctx);
        if (Array.isArray(res.results)) { // nostr live: per-relay rows only (spec §4)
          for (const rr of res.results) ledger.append({ kind: "social-state", type: "result", ts: nowIso(), content_id: contentId, attempt, ...rr, error: rr.error === undefined ? undefined : scrub(rr.error) });
          const okAny = res.results.some((r) => r.status === "ok");
          resultsByTarget[t] = { status: okAny ? "ok" : res.results[0]?.status ?? "uncertain", event_id: res.event_id };
          log(`result: nostr -> ${okAny ? "ok" : "not-ok"} x${res.results.length} relays`);
          return;
        }
        row = { target: t, status: res.status, url: res.url ?? null, event_id: res.event_id ?? null, error: res.error == null ? null : scrub(res.error) };
      }
    } catch (e) {
      if (e.renderError || e.missingDep) row = { target: t, status: "error", error: scrub(e.message) };
      else row = { target: t, status: "uncertain", error: scrub(`adapter crash: ${e.message}`) };
    }
    row = { kind: "social-state", type: "result", ts: nowIso(), content_id: contentId, attempt, ...row, ...(dryRun ? { dry_run: true } : {}) };
    // cor#F5: re-sample the ledger JUST before appending - a parallel sibling
    // task (or a crashed-then-resumed run) may have landed a terminal-good row
    // for this target between the single pre-fan-out snapshot and now. A row
    // that is about to double-fire gets downgraded to a duplicate-suppressed
    // note (the wire call already happened for THIS task; the ledger keeps one
    // terminal-good row and marks the second attempt suppressed, never a
    // second fake ok).
    const fresh = latestStatusMap(ledger, contentId, dryRun);
    const freshDone = t === "nostr" ? fresh.nostrAny === "done" : fresh[t] === "ok" || fresh[t] === "simulated";
    if (freshDone && (row.status === "ok" || row.status === "simulated")) {
      resultsByTarget[t] = { target: t, status: "duplicate-suppressed", note: "another attempt already recorded a terminal-good row for this target; this attempt's wire result was not re-recorded" };
      log(`result: ${t} -> duplicate-suppressed (another row already terminal-good for this target)`);
      return;
    }
    ledger.append(row);
    resultsByTarget[t] = row;
    log(`result: ${t} -> ${row.status}${row.error ? ` (${row.error.slice(0, 80)})` : ""}${row.status === "uncertain" ? "  [WARN never auto-retried - look manually]" : ""}`);
  });
  await Promise.allSettled(tasks);
  await pumpMicrotasks();

  // 8. deposit step - ALWAYS lands (spec §5.6: even if every platform fails).
  // A3: the whole deposit step is inside its own try/catch - an artifact-store or
  // adapter-throw escape must at worst produce a WARN + explicit failure return,
  // never a process crash that loses the deposit for a publish that DID fire.
  // (The ws-emitter crash class is killed at the source in nostr.mjs live(); see
  // A3 regression test which replays breaker F1's raw-TCP sink.)
  const provenance = {
    file: rel, title: data.title, stage_ts: staged.ts, confirm_ts: ts,
    confirm_prefix: confirmPrefix, targets, tool_version: TOOL_VERSION,
    signed_payload: signedPayload, signature, signature_pubkey: pubHex, signature_tier: effTierFinal,
    key_source: resumeFrom ? "reused-intent-payload" : keySource, key_pubkey_fingerprint: keyFingerprint,
    host: "gravitywell", dry_run: !!dryRun,
  };
  let artifact = null;
  let depositAttempted = false;
  try {
    if (dryRun) {
      artifact = writeTestArtifact({ baseDir: BASE_DIR, contentId, fileBytes: bytes, provenance });
    } else {
      mkdirSync(statePath("outbox"), { recursive: true });
      const local = statePath(`outbox/${contentId}.md`);
      writeFileSync(local, bytes);
      depositAttempted = true;
      const art = depositArtifactToBrix({ sshTarget: envFile.env.BRIX_SSH_TARGET ?? process.env.BRIX_SSH_TARGET, depositDir: config.brix?.deposit_dir ?? "/room/seams", contentId, localFile: local, provenanceObj: provenance });
      artifact = { ...art, verified: verifyArtifact(statePath(`outbox/${contentId}.md`), contentId).verified && art.verified };
    }
  } catch (e) {
    console.error(`WARN: deposit step failed AFTER fan-out (${scrub(e.message)}) - the publish DID fire; complete the deposit with: poster resume ${contentId.slice(0, 12)}`);
    artifact = { path: dryRun ? `${BASE_DIR}/test-artifacts/${contentId}.md` : `${config.brix?.deposit_dir ?? "/room/seams"}/${contentId}.md`, host: dryRun ? "test" : "brix", sha256: contentId, verified: false, deposit_failed: true, deposit_error: scrub(e.message) };
  }
  log(`deposit artifact: ${artifact.path} sha256=${artifact.sha256?.slice(0, 16)}... verified=${artifact.verified}${dryRun ? " (TEST store - pinned /room/seams/ is live-only)" : ""}`);
  if (!artifact.verified) console.error("WARN: deposit artifact byte-identity FAILED - inspect before trusting the row");

  const platforms = {};
  for (const [t, r] of Object.entries(resultsByTarget)) {
    if (t === "nostr") { const ids = [...new Set(ledger.rows().filter((x) => x.type === "result" && x.content_id === contentId && String(x.target).startsWith("nostr:") && !!x.dry_run === !!dryRun && x.event_id).map((x) => x.event_id))]; if (ids.length) platforms.nostr = ids; }
    else if (r.url || (r.status === "ok" || r.status === "simulated")) platforms[t] = r.url ?? `simulated:${t}`;
  }
  if (ledger.hasDeposit(contentId, { dryRun })) {
    log("deposit: pointer row already present - not re-appended (append-only ledger)");
  } else {
    const row = buildDepositRow({
      contentId, title: data.title, tags: data.tags,
      canonical: { url: data.canonical_url, kind: data.canonical_kind },
      artifact, platforms, supersedes: data.supersedes ?? null,
      signature, signaturePubkey: pubHex, signatureTier: effTierFinal, signedPayload, dryRun,
      keySource, keyFingerprint,
    });
    ledger.append(row);
    log("deposit: pointer row appended WITH signature + tier");
  }

  log(`\nSUMMARY ${contentId.slice(0, 12)} [${dryRun ? "DRY RUN - test ledger only, zero network" : "LIVE"}]: ${Object.entries(resultsByTarget).map(([t, r]) => `${t}=${r.status}`).join(" ") || "all targets already ok"}; deposit=${artifact.verified ? "verified" : "UNVERIFIED"} tier=${effTierFinal}`);
  return { ok: true, contentId, dryRun, results: resultsByTarget, artifact, tier: effTierFinal };
}

/** A3: let pending ws/timer callbacks (relay socket teardown) settle deterministically. */
function pumpMicrotasks() { return new Promise((r) => setImmediate(r)); }

function throwawayNostrSk() {
  const b = Buffer.from(cryptoRandomBytes(32));
  return new Uint8Array(b);
}
import { randomBytes as cryptoRandomBytes } from "node:crypto";

// ---------- resume (spec §5/§7) ----------
// A4 (breaker F2): tier/envPath flow through from the env file so the live resume
// path works. A1/cor#F2: resume reuses the intent row's persisted signed payload
// (no re-signing; no new consent authored). Targets = intent.targets minus done.
async function cmdResume({ contentId, dryRun, envPath }) {
  const envFile = loadEnvFile(envPath);
  const ledger = new Ledger(ledgerPath(dryRun));
  const intents = ledger.rows().filter((r) => r.type === "intent" && (r.content_id === contentId || String(r.content_id).startsWith(contentId)));
  if (!intents.length) { console.error(`resume: no intent row for ${contentId} in ${dryRun ? "TEST" : "live"} ledger`); return { ok: false }; }
  const intent = intents[intents.length - 1];
  const fileRel = intent.file;
  const abs = resolvePostPath(fileRel);
  if (sha256File(abs) !== intent.content_id) { console.error("resume: file bytes no longer match content_id - an edit is a NEW post (new stage+publish), never a resume"); return { ok: false }; }
  const status = latestStatusMap(ledger, intent.content_id, dryRun);
  const isDone = (t) => t === "nostr" ? status.nostrAny === "done" : status[t] === "ok" || status[t] === "simulated";
  const missing = intent.targets.filter((t) => !isDone(t)); // operator-invoked: re-fires error AND uncertain (uncertain only ever retried by explicit resume, per spec §1.3)
  if (!missing.length && ledger.hasDeposit(intent.content_id, { dryRun })) { console.log("resume: nothing missing"); return { ok: true, noop: true }; }
  console.log(`resume ${intent.content_id.slice(0, 12)}: re-firing [${missing.join(", ") || "-"}]${ledger.hasDeposit(intent.content_id, { dryRun }) ? "" : " + deposit"}`);
  // A4: tier comes from the operator's env file (SEAMS_SIGNING_TIER) or --tier-style
  // env override; the live gate still verifies everything as in a direct publish.
  const tier = envFile.env.SEAMS_SIGNING_TIER ?? undefined;
  return cmdPublish({
    file: fileRel,
    confirmPrefix: intent.content_id.slice(0, 12),
    dryRun,
    envPath,
    quiet: false,
    resumeFrom: { intentId: intent.content_id, payload: intent },
    forcedTargets: missing.length ? missing : intent.targets,
    tier,
  });
}

// ---------- doctor (the ONLY timer-safe command; cron never publishes) ----------
/**
 * A5 LEDGER TRUST (sec#4, breaker F3/F4/F5, claims-F1): doctor --verify re-verifies
 * EVERY signature + payload/venue hashes + sidecar agreement. Only then may it say
 * schema-clean. Unsigned / truncated-sig / forged-sig deposits are named, not waved
 * through; tier escalation by ledger rewrite is caught against the intent row's
 * persisted signature fields; deposit artifacts are re-hashed at content_id.
 */
function verifyLedgerDeep(ledger) {
  const problems = [];
  const rows = ledger.rows();
  const intentsByContent = new Map();
  for (const r of rows) {
    if (r.__malformed) { problems.push(`line ${r.__line}: malformed JSON`); continue; }
    try { validateLedgerRow(r); } catch (e) { problems.push(`line ${r.__line}: ${e.message}`); continue; }
    if (r.type === "intent") {
      if (!intentsByContent.has(r.content_id)) intentsByContent.set(r.content_id, []);
      intentsByContent.get(r.content_id).push(r);
    }
  }
  const deposits = rows.filter((r) => r.type === "deposit" && !r.__malformed);
  for (const d of deposits) {
    // signature format gate (validator only checks 128-hex when the TOOL wrote the row)
    if (!/^[0-9a-f]{128}$/.test(d.signature ?? "")) {
      problems.push(`line ${d.__line}: deposit ${d.content_id.slice(0, 12)} signature missing/truncated - UNSIGNED DEPOSITS DO NOT SATISFY IDEMPOTENCY TRUST`);
      continue;
    }
    if (!/^[0-9a-f]{64}$/.test(d.signature_pubkey ?? "")) {
      problems.push(`line ${d.__line}: deposit ${d.content_id.slice(0, 12)} pubkey malformed`);
      continue;
    }
    // re-verify the signature against a reconstructable payload: prefer the intent
    // row's persisted signed_payload; fall back to sidecars/test-artifacts.
    const intents = intentsByContent.get(d.content_id) ?? [];
    let payload = intents.find((i) => i.signature === d.signature && i.signed_payload && sha256hex(i.signed_payload) === d.signed_payload_sha256)?.signed_payload;
    let payloadSource = "intent row";
    if (!payload && d.dry_run) {
      const sidecar = `${BASE_DIR}/test-artifacts/${d.content_id}.provenance.json`;
      try {
        const prov = JSON.parse(readFileSync(sidecar, "utf8"));
        if (sha256hex(prov.signed_payload) === d.signed_payload_sha256) { payload = prov.signed_payload; payloadSource = "provenance sidecar"; }
      } catch { /* fall through */ }
    }
    if (!payload) {
      problems.push(`line ${d.__line}: deposit ${d.content_id.slice(0, 12)} no payload found matching signed_payload_sha256 - cannot re-verify signature`);
      continue;
    }
    if (!verifySignature(d.signature_pubkey, payload, d.signature)) {
      problems.push(`line ${d.__line}: deposit ${d.content_id.slice(0, 12)} SIGNATURE INVALID (forged or tampered) - payload source: ${payloadSource}`);
      continue;
    }
    // tier agreement: deposit tier must match the intent row's tier (breaker F4 escalation check)
    const intent = intents.find((i) => i.signature === d.signature);
    if (intent && intent.signature_tier !== d.signature_tier) {
      problems.push(`line ${d.__line}: deposit tier ${d.signature_tier} != intent row tier ${intent.signature_tier} - TIER ESCALATION detected`);
    }
    // artifact byte-identity: the deposit pointer must resolve to real bytes
    // (TEST-store rows point at their own recorded path; the tool's own rows use
    // BASE_DIR/test-artifacts, so trust the row's recorded path first, then fall back.)
    const recordedPath = d.deposit_artifact?.path;
    const testPath = `${BASE_DIR}/test-artifacts/${d.content_id}.md`;
    const artPath = d.deposit_artifact?.host === "test"
      ? (recordedPath && existsSync(recordedPath) ? recordedPath : testPath)
      : (recordedPath ?? testPath);
    if (artPath) {
      const v = verifyArtifact(artPath, d.content_id);
      if (!v.verified) problems.push(`line ${d.__line}: deposit artifact NOT byte-verified at content_id (${v.reason ?? "hash mismatch"})`);
      else if (d.dry_run) {
        // venue hashes inside the payload must match renders recomputed from the artifact bytes
        try {
          const pv = JSON.parse(payload);
          const { data, body } = parseFrontmatter(readFileSync(artPath, "utf8"));
          const rendered = renderAll({ data, body }, loadConfig());
          for (const [t, h] of Object.entries(pv.venues ?? {})) {
            if (rendered[t] === undefined || sha256hex(rendered[t]) !== h) problems.push(`line ${d.__line}: signed venue hash for ${t} does not match a re-render of the artifact bytes`);
          }
        } catch (e) { problems.push(`line ${d.__line}: artifact venue re-render failed: ${e.message.slice(0, 120)}`); }
      }
    } else {
      problems.push(`line ${d.__line}: deposit row has no artifact pointer`);
    }
  }
  return problems;
}

// import row validator for deep verify (kept narrow)
import { validateRow as validateLedgerRow } from "./lib/ledger.mjs";

async function cmdDoctor({ net, envPath, verify }) {
  const config = loadConfig();
  const envFile = loadEnvFile(envPath);
  const lines = [];
  const push = (level, msg) => lines.push(`[${level}] ${msg}`);
  push("ok", `seams-poster ${TOOL_VERSION} (spec v2-final + signed-consent law 2026-12-06)`);
  push("info", `env file: ${envFile.path}${envFile.missing ? " (MISSING - adapters will skip/error without creds)" : ` mode=${envFile.mode}`}`);
  for (const w of envPermsWarn(envFile, { allowLoose: envFile.path?.includes("/test/") })) push("warn", w);
  push(config.live_enabled === true ? "warn" : "info", `live_enabled=${config.live_enabled} (this phase must be false; live = gated act)`);
  const fpAllow = config.signer_pubkey_fingerprints;
  push(Array.isArray(fpAllow) && fpAllow.length ? "info" : "warn", `signer pubkey fingerprint allowlist: ${Array.isArray(fpAllow) && fpAllow.length ? fpAllow.length + " pinned" : "EMPTY - live publish refuses until operator keys are pinned in config.json (A2)"}`);
  const bw = loadBannedWords(config, BASE_DIR);
  push(bw.length ? "info" : "warn", `banned-words lint: ${bw.length ? `${bw.length} words loaded` : "list pending Erah enumeration - hook active in warn-only mode"}`);
  const staged = loadStaged();
  push("info", staged ? `staged: ${staged.file} sha=${staged.sha256.slice(0, 12)} at ${staged.ts}` : "no staged manifest");
  if (staged) { const w = stagedFreshnessWarning(staged); if (w) push("warn", w); }
  for (const [name, dry] of [["live ledger.jsonl", false], ["TEST ledger", true]]) {
    const ledger = new Ledger(ledgerPath(dry));
    const s = ledger.scan();
    if (verify) {
      // A5: --verify re-verifies EVERYTHING before any "clean" is claimed
      const deep = verifyLedgerDeep(ledger);
      const all = [...s.problems, ...deep];
      push(all.length ? "warn" : "ok", `${name} (--verify): ${s.count} rows, ${all.length ? "VERIFICATION PROBLEMS: " + all.join("; ") : "signatures + payload/venue hashes + artifact bytes all re-verified clean"}`);
    } else {
      push(s.problems.length ? "warn" : "ok", `${name}: ${s.count} rows, ${s.problems.length ? "problems: " + s.problems.join("; ") : "schema-clean"}${s.problems.length || true ? " (add --verify to re-verify all signatures + artifact bytes)" : ""}`);
    }
  }
  if (!config.nostr?.relays?.length) push("warn", "no nostr relays configured");
  if (!config.fediverse?.instance_url || config.fediverse.instance_url.includes("REPLACE_ME")) push("warn", "fediverse instance_url is a placeholder - set before any live use");
  if (!net) { push("info", "network checks skipped (dry by default; add --net for verify_credentials/token-mint/relay pings)"); }
  else {
    if (envFile.env.FEDIVERSE_TOKEN && config.fediverse?.instance_url && !config.fediverse.instance_url.includes("REPLACE_ME")) {
      const cl = await fediverse.charLimit({ env: envFile.env, config, persistTo: statePath("fe-limits.json") });
      push("info", `fediverse char limit: ${cl.max_toot_chars} (${cl.source})${cl.persisted ? " - persisted for stage/render (B6)" : ""}`);
    }
    if (config.nostr?.relays?.length) {
      const net = await import("node:net");
      for (const r of config.nostr.relays) {
        const ok = await new Promise((res) => {
          const socs = net.connect({ host: new URL(r).host, port: new URL(r).port || 443, timeout: 4000 });
          socs.on("connect", () => { socs.destroy(); res(true); });
          socs.on("error", () => res(false)); socs.on("timeout", () => { socs.destroy(); res(false); });
        });
        push(ok ? "ok" : "warn", `relay tcp: ${r} ${ok ? "reachable" : "UNREACHABLE"}`);
      }
    }
  }
  console.log(lines.join("\n"));
  return { ok: true, lines };
}

// ---------- retract (operator-typed after manual platform delete) ----------
function cmdRetract({ contentId, target, note, dryRun }) {
  const ledger = new Ledger(ledgerPath(dryRun));
  const full = ledger.rows().find((r) => String(r.content_id).startsWith(contentId))?.content_id ?? contentId;
  ledger.append({ kind: "social-state", type: "retract", ts: nowIso(), content_id: full, target, note, ...(dryRun ? { dry_run: true } : {}) });
  console.log(`retract row appended for ${full.slice(0, 12)} ${target}`);
  return { ok: true };
}

// ---------- rehearsal: one-command full dry-run across all three venues ----------
async function cmdRehearsal({ post, envPath, fresh }) {
  const postRel = post ?? "posts/2026-12-06-shapes-wedge-hello.md";
  const results = [];
  const check = (name, pass, detail = "") => { results.push({ name, pass, detail }); console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`); };

  if (fresh) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const arch = statePath(`archive/rehearsal-${stamp}`);
    mkdirSync(arch, { recursive: true });
    for (const p of ["test-ledger.jsonl"]) if (existsSync(`${BASE_DIR}/${p}`)) renameSync(`${BASE_DIR}/${p}`, `${arch}/${p}`);
    if (existsSync(`${BASE_DIR}/test-artifacts`)) renameSync(`${BASE_DIR}/test-artifacts`, `${arch}/test-artifacts`);
    console.log(`rehearsal: previous TEST ledger/artifacts archived to ${relative(BASE_DIR, arch)} (moved, never deleted)`);
  }

  console.log(`\n--- rehearsal post: ${postRel} (env: ${envPath ?? "fake test env"}) ---`);
  const env = envPath ?? "test/fake-env";
  const absEnv = resolve(BASE_DIR, env);
  if (!existsSync(absEnv)) throw new Error(`rehearsal env file missing: ${env}`);

  cmdStage({ file: postRel });
  const id = sha256File(resolvePostPath(postRel));

  // negative proof 1: publish without --confirm is refused
  const rowsBefore = lineCount(ledgerPath(true));
  let refused1 = false;
  try { await cmdPublish({ file: postRel, confirmPrefix: undefined, dryRun: true, envPath: absEnv, quiet: true }); }
  catch (e) { refused1 = /consent gate REFUSED/.test(e.message); }
  check("consent gate refuses publish without --confirm", refused1 && lineCount(ledgerPath(true)) === rowsBefore);

  // negative proof 2: wrong confirm prefix refused
  let refused2 = false;
  try { await cmdPublish({ file: postRel, confirmPrefix: "00000000", dryRun: true, envPath: absEnv, quiet: true }); }
  catch (e) { refused2 = /consent gate REFUSED/.test(e.message); }
  check("consent gate refuses a wrong --confirm prefix", refused2 && lineCount(ledgerPath(true)) === rowsBefore);

  // negative proof 3: edited-after-stage is refused (simulated edit -> staged hash mismatch)
  const stagedP = statePath("staged.json");
  const stagedBackup = readFileSync(stagedP, "utf8");
  const tampered = JSON.parse(stagedBackup);
  tampered.sha256 = "f".repeat(64); // pretend the operator edited the file after staging
  writeFileSync(stagedP, JSON.stringify(tampered));
  let refused3 = false;
  try { await cmdPublish({ file: postRel, confirmPrefix: id.slice(0, 12), dryRun: true, envPath: absEnv, quiet: true }); }
  catch (e) { refused3 = /consent gate REFUSED/.test(e.message); }
  writeFileSync(stagedP, stagedBackup);
  check("consent gate refuses an edited-after-stage file", refused3 && lineCount(ledgerPath(true)) === rowsBefore);

  const fresh1 = await cmdPublish({ file: postRel, confirmPrefix: id.slice(0, 12), dryRun: true, envPath: absEnv, quiet: true });
  check("dry-run publish completes (stage -> confirm -> sign -> fan-out -> deposit)", fresh1.ok === true, `tier=${fresh1.tier}`);

  const ledger = new Ledger(ledgerPath(true));
  const rows = ledger.rows();
  const deposits = rows.filter((r) => r.type === "deposit" && r.content_id === id);
  check("exactly ONE deposit row for content_id", deposits.length === 1, `${deposits.length} row(s)`);
  const dep = deposits[0];
  check("deposit row carries ed25519 signature", typeof dep?.signature === "string" && /^[0-9a-f]{128}$/.test(dep.signature));
  check("deposit row carries signature tier (agent-affirmed for dry runs)", dep?.signature_tier === "agent-affirmed", `tier=${dep?.signature_tier}`);
  check("deposit row carries signer pubkey + signed_payload_sha256", /^[0-9a-f]{64}$/.test(dep?.signature_pubkey ?? "") && /^[0-9a-f]{64}$/.test(dep?.signed_payload_sha256 ?? ""));
  check("deposit row is kind=canonical and pointer-pure (canonical is a {url,kind} pointer)", dep?.kind === "canonical" && typeof dep?.canonical === "object" && typeof dep?.canonical?.url === "string");
  check("deposit row platforms map covers all three venues", !!dep?.platforms?.reddit && !!dep?.platforms?.fediverse && Array.isArray(dep?.platforms?.nostr) && dep.platforms.nostr.length > 0, JSON.stringify(dep?.platforms ?? {}));

  // signature end-to-end verify from provenance sidecar
  const sidecar = `${BASE_DIR}/test-artifacts/${id}.provenance.json`;
  let sigOk = false;
  if (dep && existsSync(sidecar)) {
    const prov = JSON.parse(readFileSync(sidecar, "utf8"));
    sigOk = verifySignature(prov.signature_pubkey, prov.signed_payload, prov.signature) && sha256hex(prov.signed_payload) === dep.signed_payload_sha256;
  }
  check("signature verifies against pubkey over canonical payload (end-to-end)", sigOk);

  // artifact byte-identity
  const art = verifyArtifact(`${BASE_DIR}/test-artifacts/${id}.md`, id);
  check("deposit artifact byte-identity re-hash verified", art.verified === true, `sha=${art.sha256?.slice(0, 12)}`);

  // result rows: one per venue (nostr per relay), all simulated + dry_run flagged
  const rr = rows.filter((r) => r.type === "result" && r.content_id === id);
  check("result rows: reddit + fediverse + >=1 nostr relay, all simulated",
    rr.some((r) => r.target === "reddit" && r.status === "simulated") &&
    rr.some((r) => r.target === "fediverse" && r.status === "simulated") &&
    rr.filter((r) => String(r.target).startsWith("nostr:")).length >= 1 &&
    rr.every((r) => r.dry_run === true), rr.map((r) => `${r.target}:${r.status}`).join(","));
  check("intent row present, kind=canonical, precedes results", rows.findIndex((r) => r.type === "intent") >= 0 && rows.findIndex((r) => r.type === "intent") < rows.findIndex((r) => r.type === "result"));

  // idempotency: second identical publish = no-op
  const rowsMid = lineCount(ledgerPath(true));
  const again = await cmdPublish({ file: postRel, confirmPrefix: id.slice(0, 12), dryRun: true, envPath: absEnv, quiet: true });
  check("second identical publish is a no-op (ledger idempotency)", again.noop === true && lineCount(ledgerPath(true)) === rowsMid);

  // live gate proof: live publish refused in this phase
  const rowsLate = lineCount(ledgerPath(false));
  const liveAttempt = await cmdPublish({ file: postRel, confirmPrefix: id.slice(0, 12), dryRun: false, envPath: absEnv, quiet: true });
  check("live publish is refused fail-closed in this phase (live gate)", liveAttempt.ok === false && liveAttempt.refused === "live-gate" && lineCount(ledgerPath(false)) === rowsLate);

  // zero-network proof: the live ledger file was never touched, and no wire socket
  // was opened (adapters' plan() paths take no fetch; wire calls were printed only)
  check("live ledger.jsonl untouched by rehearsal", !existsSync(ledgerPath(false)) || lineCount(ledgerPath(false)) === 0);

  // NEW hardening checks (fix-lane 2026-12-06):
  // (a) A1: render-hash drift between stage and publish is refused. Uses the
  // resume-demo post (not yet published at this point) so the publish reaches
  // the hash assert instead of returning no-op early.
  const driftPost = "posts/2026-12-06-resume-demo.md";
  const driftRowsBefore = lineCount(ledgerPath(true));
  cmdStage({ file: driftPost });
  const driftId = sha256File(resolvePostPath(driftPost));
  const stagedTamperBackup = readFileSync(stagedP, "utf8");
  const tamperedHashes = JSON.parse(stagedTamperBackup);
  tamperedHashes.rendered_sha256.reddit = "a".repeat(64); // pretend the render changed since review
  writeFileSync(stagedP, JSON.stringify(tamperedHashes));
  let driftRefused = false;
  try { await cmdPublish({ file: driftPost, confirmPrefix: driftId.slice(0, 12), dryRun: true, envPath: absEnv, quiet: true }); }
  catch (e) { driftRefused = /CONSENT-TO-BYTES REFUSED/.test(e.message); }
  writeFileSync(stagedP, stagedTamperBackup);
  check("A1: rendered-text drift between staging and publish is refused (nothing fires)", driftRefused && lineCount(ledgerPath(true)) === driftRowsBefore);

  // (b) A1/cor#F2: a resume without a persisted signed payload is refused with the
  // consent-consumed message. Stage the target post first (consent gate needs the
  // staged manifest to match), then hand-write an OLD-SHAPE intent row (no payload).
  cmdStage({ file: postRel });
  const keeperLedger = ledgerPath(true);
  const goodRows = readFileSync(keeperLedger, "utf8").split("\n").filter((l) => l.trim());
  const kept = goodRows.filter((l) => { try { const r = JSON.parse(l); return !(r.type === "result" && r.content_id === id && r.target === "reddit"); } catch { return true; } });
  const preResume = goodRows.length - kept.length;
  writeFileSync(keeperLedger, kept.join("\n") + "\n");
  // strip the signed payload from the last intent row to simulate a pre-A1 ledger
  const stripped = kept.map((l) => { try { const r = JSON.parse(l); if (r.type === "intent" && r.content_id === id) { const { signed_payload, signature, signature_pubkey, signature_tier, ...rest } = r; return JSON.stringify(rest); } } catch {} return l; });
  writeFileSync(keeperLedger, stripped.join("\n") + "\n");
  let consentConsumedRefused = false;
  try { await cmdResume({ contentId: id.slice(0, 12), dryRun: true, envPath: absEnv }); }
  catch (e) { consentConsumedRefused = /consent was consumed|persisted signed payload/.test(e.message); }
  // restore the ledger exactly as it was before this probe
  writeFileSync(keeperLedger, goodRows.join("\n") + "\n");
  check("A1: resume refuses a consent row with no persisted signed payload ('consent consumed')", consentConsumedRefused, `re-fired rows would have been ${preResume}`);

  // (c) A5: standalone post-verify.mjs re-verifies the whole ledger externally
  // B8/resume-demo: exercise the resume journal flow on the TEST ledger (the
  // claims-lens reproduction, now part of the standing rehearsal evidence).
  cmdStage({ file: driftPost });
  const demoId = sha256File(resolvePostPath(driftPost));
  const rowsPreDemo = lineCount(ledgerPath(true));
  const demo1 = await cmdPublish({ file: driftPost, confirmPrefix: demoId.slice(0, 12), dryRun: true, envPath: `${BASE_DIR}/test/fake-env-no-fediverse`, quiet: true });
  check("resume demo: partial fan-out (fediverse skipped) still deposits", demo1.ok === true && !!demo1.artifact, `reddit=${demo1.results?.reddit?.status} fe=${demo1.results?.fediverse?.status}`);
  const demoLedger = new Ledger(ledgerPath(true));
  const demoDepositCount = demoLedger.rows().filter((r) => r.type === "deposit" && r.content_id === demoId).length;
  const demo2 = await cmdResume({ contentId: demoId.slice(0, 12), dryRun: true, envPath: `${BASE_DIR}/test/fake-env` });
  const demoDepositAfter = demoLedger.rows().filter((r) => r.type === "deposit" && r.content_id === demoId).length;
  check("resume demo: resume re-fires ONLY fediverse; deposit row NOT re-appended", demo2.ok === true && demoDepositAfter === demoDepositCount && demoDepositCount === 1, `deposit rows ${demoDepositCount} -> ${demoDepositAfter}`);

  let postVerifyOk = false;
  try {
    const { execFileSync } = await import("node:child_process");
    execFileSync("node", ["post-verify.mjs", "--ledger", "test-ledger.jsonl", "--artifacts", "test-artifacts"], { cwd: BASE_DIR, encoding: "utf8", timeout: 20000, stdio: "pipe" });
    postVerifyOk = true;
  } catch (e) { console.error(e.stdout?.toString?.() ?? "", e.stderr?.toString?.() ?? ""); }
  check("A5: post-verify.mjs (zero project imports) re-verifies the fresh ledger + artifacts", postVerifyOk);

  const failed = results.filter((r) => !r.pass);
  console.log(`\nREHEARSAL VERDICT: ${failed.length === 0 ? "PASS" : "FAIL"} (${results.length - failed.length}/${results.length} checks)`);
  console.log(`TEST ledger: ${ledgerPath(true).replace(BASE_DIR + "/", "")} | artifacts: test-artifacts/ | pinned /room/seams/ NOT written (live-only)`);
  return { ok: failed.length === 0, results };
}

function lineCount(p) { return existsSync(p) ? readFileSync(p, "utf8").split("\n").filter((l) => l.trim()).length : 0; }

/** latest status per target for a content_id (dry-run/live ledger modes separated). */
function latestStatusMap(ledger, contentId, dryRun) {
  const map = {};
  let nostrAny = null;
  const fold = (s) => { // fold any nostr-targeted status into nostrAny (done dominates)
    if (s === "ok" || s === "simulated") nostrAny = "done";
    else if (s === "uncertain" && nostrAny !== "done") nostrAny = nostrAny === "done" ? nostrAny : "uncertain";
    else if ((s === "error" || s === "skipped") && !nostrAny) nostrAny = s;
  };
  for (const r of ledger.resultsFor(contentId)) {
    if (!!r.dry_run !== !!dryRun) continue;
    const t = String(r.target);
    if (t === "nostr") { fold(r.status); map.nostrAgg = r.status; continue; }
    if (t.startsWith("nostr:")) { fold(r.status); continue; }
    map[t] = r.status;
  }
  map.nostrAny = nostrAny;
  return map;
}

// ---------- mint-fediverse (operator helper; network only when operator runs it) ----------
async function cmdMintFediverse({ instance }) {
  console.log(`mint-fediverse ${instance} - out-of-band OAuth walk (spec §6.2):`);
  console.log(`  1. POST ${instance}/api/v1/apps  (client_name, redirect_uris=urn:ietf:wg:oauth:2.0:oob, scopes="read write")`);
  console.log(`  2. open in browser: ${instance}/oauth/authorize?client_id=<id>&redirect_uri=urn:ietf:wg:oauth:2.0:oob&response_type=code&scope=read+write`);
  console.log(`  3. Allow, copy the oob code`);
  console.log(`  4. POST ${instance}/oauth/token  (grant_type=authorization_code, code=<oob>, redirect_uri=urn:ietf:wg:oauth:2.0:oob, client_id, client_secret)`);
  console.log(`  5. store access token as FEDIVERSE_TOKEN in the chmod-600 env file (outside the tool dir)`);
  console.log(`  Note (GoToSocial <0.19.0): tokens are NOT scoped - full account privilege. Prefer the settings-panel app path.`);
  console.log(`  (no network call is made here; run the walk in a browser - this helper never posts)`);
  return { ok: true };
}

// ---------- CLI ----------
function parseArgs(argv) {
  const cmd = argv[0];
  const args = { _: argv.slice(1) };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--confirm") args.confirm = argv[++i];
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--only") args.only = argv[++i].split(",");
    else if (a === "--tier") args.tier = argv[++i];
    else if (a === "--env") args.env = argv[++i];
    else if (a === "--note") args.note = argv[++i];
    else if (a === "--net") args.net = true;
    else if (a === "--verify") args.verify = true;
    else if (a === "--fresh") args.fresh = true;
    else if (a === "--post") args.post = argv[++i];
    else if (a === "--from-launcher") args.fromLauncher = argv[++i];
  }
  return { cmd, args };
}

const { cmd, args } = parseArgs(process.argv.slice(2));
const isMain = await import("node:url").then(({ pathToFileURL }) =>
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href);
if (isMain) try {
  let out;
  switch (cmd) {
    case "stage": out = cmdStage({ file: args._[0] }); break;
    case "stage-confirm": out = cmdStageConfirm({ file: args._[0] }); break;
    case "publish": out = await cmdPublish({ file: args._[0], confirmPrefix: args.confirm, dryRun: args.dryRun, only: args.only, tier: args.tier, envPath: args.env ? resolve(BASE_DIR, args.env) : undefined, fromLauncher: args.fromLauncher ? resolve(BASE_DIR, args.fromLauncher) : undefined }); break;
    case "resume": out = await cmdResume({ contentId: args._[0], dryRun: args.dryRun, envPath: args.env ? resolve(BASE_DIR, args.env) : undefined }); break;
    case "doctor": out = await cmdDoctor({ net: args.net, verify: args.verify, envPath: args.env ? resolve(BASE_DIR, args.env) : undefined }); break;
    case "retract": out = cmdRetract({ contentId: args._[0], target: args._[1], note: args.note ?? "operator retract", dryRun: args.dryRun }); break;
    case "rehearsal": out = await cmdRehearsal({ post: args.post, envPath: args.env ? resolve(BASE_DIR, args.env) : undefined, fresh: args.fresh }); break;
    case "mint-fediverse": out = await cmdMintFediverse({ instance: args._[0] }); break;
    default:
      console.log("usage: poster <stage|stage-confirm|publish|resume|doctor|retract|rehearsal|mint-fediverse> [options]");
      console.log("  stage posts/<file>.md");
      console.log("  stage-confirm posts/<file>.md   (freeze the canonical payload + emit the launcher handoff bundle)");
      console.log("  publish posts/<file>.md --confirm <sha256-prefix8+> [--dry-run] [--tier hardware-key|launcher|pin|agent-affirmed] [--env <envfile>] [--only reddit,fediverse,nostr] [--from-launcher <returned-fields.json>]");
      console.log("    (--from-launcher is the two-phase submit-publish: verify the launcher's signature over the");
      console.log("     frozen bytes - THE DIGEST SEAM - against the pinned fingerprint BEFORE any fire; live only)");
      console.log("  resume <content-id> [--dry-run]");
      console.log("  doctor [--net] [--verify]   (verify re-checks every ledger signature + artifact bytes)");
      console.log("  retract <content-id> <target> --note \"...\"");
      console.log("  rehearsal [--fresh] [--post posts/<file>.md] [--env <envfile>]");
      console.log("  mint-fediverse <instance-url>");
      process.exit(cmd ? 2 : 0);
  }
  if (out && out.ok === false) process.exitCode = 1;
} catch (e) {
  console.error(`ERROR: ${e.message}`);
  process.exitCode = 1;
}

// exported for the test suite (importing this module must not run the CLI)
export { cmdPublish, cmdStage, cmdStageConfirm, cmdResume, cmdRehearsal, cmdDoctor, consentGate, liveGate, prepare, latestStatusMap, ledgerPath, assertRenderedMatchesSignedAndStaged, verifyLedgerDeep, resolvePostPath, verifyLauncherBundle, normalizeLauncherReturn, _setTestHooks, _resetTestHooks };
