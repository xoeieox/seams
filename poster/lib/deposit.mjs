// Pointer-row deposit writer (spec §4, §5.5, §8 + Erah's signed-consent law).
// The ledger row IS the deposit; the convention-conformant artifact (byte-identical
// canonical file + provenance sidecar) lands at the pinned store. In this phase,
// artifact writes go to the in-worktree TEST store (test-artifacts/) and rows go
// to the TEST ledger only - the live BRIX path (/room/seams/ via rsync over ssh,
// per decision/seams-social-push-deposit-pin-2026-11-24) is implemented but
// reachable only from a live, signed, gated publish (never a dry run).

import { writeFileSync, readFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { dirname } from "node:path";
import { sha256hex } from "./sign.mjs";

function hashFile(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Write byte-identical artifact + provenance sidecar to the local TEST store, re-hash verify. */
export function writeTestArtifact({ baseDir, contentId, fileBytes, provenance }) {
  const dir = `${baseDir}/test-artifacts`;
  mkdirSync(dir, { recursive: true });
  const target = `${dir}/${contentId}.md`;
  const tmp = `${target}.tmp-${process.pid}`;
  writeFileSync(tmp, fileBytes);
  renameSync(tmp, target); // atomic-ish: no torn artifact
  const sidecar = `${dir}/${contentId}.provenance.json`;
  writeFileSync(sidecar, JSON.stringify({ content_id: contentId, ...provenance }, null, 2) + "\n");
  const sha = hashFile(target);
  return { path: target, host: "test", sha256: sha, verified: sha === contentId };
}

/** Re-hash verify any artifact on local disk. */
export function verifyArtifact(path, expectedSha) {
  if (!existsSync(path)) return { verified: false, reason: `artifact missing: ${path}` };
  const sha = hashFile(path);
  return { verified: sha === expectedSha, sha256: sha };
}

/**
 * LIVE deposit artifact (Phase 0 pinned store on BRIX). Never called by a dry run.
 * rsync over ssh, then re-hash on the remote host; artifact sha MUST equal content_id.
 * B1 (sec#3): deposit_dir is validated against a strict allowlist (it comes from
 * tool-reachable config and reaches a REMOTE SHELL - metachars are refused) and
 * the remote command is single-quoted so no config value can inject shell syntax.
 */
const DEPOSIT_DIR_RE = /^\/[A-Za-z0-9._/-]*$/; // absolute, no spaces/shell metachars
export function validateDepositDir(depositDir) {
  if (typeof depositDir !== "string" || !DEPOSIT_DIR_RE.test(depositDir) || depositDir.includes("..")) {
    throw new Error(`deposit: config.brix.deposit_dir ${JSON.stringify(depositDir)} is refused - must match ^/[A-Za-z0-9._/-]*$ with no '..' (B1: this value reaches a remote shell on BRIX)`);
  }
  return depositDir;
}
function shquote(s) {
  // single-quote for the remote shell; escape embedded quotes
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}
export function depositArtifactToBrix({ sshTarget, depositDir = "/room/seams", contentId, localFile, provenanceObj, sshBin = "ssh", rsyncBin = "rsync" }) {
  if (!sshTarget) throw new Error("deposit: BRIX_SSH_TARGET not set - live deposit refused (fail closed)");
  validateDepositDir(depositDir);
  if (!/^[0-9a-f]{64}$/.test(contentId)) throw new Error("deposit: content_id must be 64-hex before reaching a remote shell");
  const remote = `${depositDir}/${contentId}.md`;
  const sideLocal = `${localFile}.provenance.json`;
  writeFileSync(sideLocal, JSON.stringify({ content_id: contentId, ...provenanceObj }, null, 2) + "\n");
  execFileSync(rsyncBin, ["-e", sshBin, "--checksum", localFile, sideLocal, `${sshTarget}:${depositDir}/`], { stdio: "pipe" });
  const out = execFileSync(sshBin, [sshTarget, `sha256sum ${shquote(remote)}`], { encoding: "utf8" });
  const sha = out.trim().split(/\s+/)[0];
  return { path: remote, host: "brix", sha256: sha, verified: sha === contentId };
}

/**
 * Build the deposit pointer row (kind: canonical). Pointer-pure: content_id +
 * locations + signature fields only, never content bytes. Carries the signed
 * proof-of-intent per Erah's law (2026-12-06): signature hex, signer pubkey,
 * signature tier, and the sha256 of the exact signed payload.
 */
export function buildDepositRow({ contentId, title, tags, canonical, artifact, platforms, supersedes, signature, signaturePubkey, signatureTier, signedPayload, dryRun, keySource, keyFingerprint }) {
  if (typeof signature !== "string" || !/^[0-9a-f]{128}$/.test(signature)) {
    throw new Error("deposit: refusing unsigned deposit row - every publish must carry an Ed25519 proof-of-intent (Erah law 2026-12-06). Fail closed.");
  }
  return {
    kind: "canonical",
    type: "deposit",
    ts: new Date().toISOString(),
    content_id: contentId,
    title,
    tags,
    canonical, // { url, kind: repo|room|node }
    deposit_artifact: { path: artifact.path, host: artifact.host, sha256: artifact.sha256 },
    canonical_verified: !!artifact.verified,
    platforms,
    supersedes: supersedes ?? null,
    // --- signed consent fields (deposit-side metadata, Erah law 2026-12-06) ---
    signature,                    // ed25519 over the canonical publish payload
    signature_pubkey: signaturePubkey,
    signature_alg: "ed25519",
    signature_tier: signatureTier, // hardware-key | launcher | pin | agent-affirmed
    signed_payload_sha256: sha256hex(signedPayload),
    // A2 key provenance: WHERE the key came from + which pinned fingerprint it
    // matched - an agent-supplied PEM can no longer masquerade as a pinned key.
    key_source: keySource ?? null,
    key_pubkey_fingerprint: keyFingerprint ?? null,
    ...(dryRun ? { dry_run: true } : {}),
  };
}

export function ensureDir(p) { mkdirSync(dirname(p), { recursive: true }); }
