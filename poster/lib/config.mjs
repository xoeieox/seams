// Config + secrets loading (spec §1.10): non-secret config in config.json; all
// secrets in ONE chmod-600 env file OUTSIDE the tool dir (path via --env or
// SEAMS_ENV_FILE, default ~/.config/seams-poster/env). Nothing secret is ever
// written to the tool dir, the ledger, or a deposit artifact. Rehearsal/test fake
// credentials live in test/fake-env (not secrets - obviously-fake values).

import { readFileSync, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fingerprintPubkey } from "./sign.mjs";

export const BASE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const TOOL_VERSION = "0.1.0";

export function loadConfig(configPath = `${BASE_DIR}/config.json`) {
  const cfg = JSON.parse(readFileSync(configPath, "utf8"));
  validateConfig(cfg);
  return cfg;
}

/** Config sanity at load (B1/B7/A2 companions): refuse values that would reach a
 *  shell, or fingerprints that are malformed (a typo must not silently gate-open). */
export function validateConfig(cfg) {
  const dd = cfg.brix?.deposit_dir;
  if (dd !== undefined && (typeof dd !== "string" || !/^\/[A-Za-z0-9._/-]*$/.test(dd) || dd.includes(".."))) {
    throw new Error(`config: brix.deposit_dir ${JSON.stringify(dd)} is refused - must match ^/[A-Za-z0-9._/-]*$ (reaches a remote shell on BRIX)`);
  }
  const fps = cfg.signer_pubkey_fingerprints;
  if (fps !== undefined) {
    if (!Array.isArray(fps)) throw new Error("config: signer_pubkey_fingerprints must be an array of 32-hex fingerprints");
    for (const fp of fps) {
      if (!/^[0-9a-f]{32}$/.test(fp)) throw new Error(`config: signer_pubkey_fingerprints entry ${JSON.stringify(fp)} is not 32-hex (fingerprint = sha256(pubkey bytes).slice(0,32))`);
    }
  }
  // P2 / two-phase confirm (seams-poster-two-phase-confirm-v0): the pinned hardware signer pubkey
  // (raw 32 bytes, hex) + its YubiKey serial. The pubkey's fingerprint MUST be in
  // signer_pubkey_fingerprints - a typo'd pubkey must not silently gate-open the ceremony bundle.
  // Both are optional; when present they are validated closed-shape and cross-checked.
  const hpk = cfg.hardware_signer_pubkey_hex;
  if (hpk !== undefined) {
    if (typeof hpk !== "string" || !/^[0-9a-f]{64}$/.test(hpk)) {
      throw new Error(`config: hardware_signer_pubkey_hex ${JSON.stringify(hpk)} is not 64-hex (raw 32-byte Ed25519 pubkey)`);
    }
    const fp = fingerprintPubkey(hpk);
    const allow = Array.isArray(fps) ? fps : [];
    if (!fp || !allow.includes(fp)) {
      throw new Error(`config: hardware_signer_pubkey_hex fingerprint ${fp} is not in signer_pubkey_fingerprints - the pinned hardware pubkey and the allowlist must agree`);
    }
  }
  const hserial = cfg.hardware_signer_serial;
  if (hserial !== undefined) {
    if (typeof hserial !== "string" || !/^[0-9]{4,12}$/.test(hserial)) {
      throw new Error(`config: hardware_signer_serial ${JSON.stringify(hserial)} is not 4-12 digits (a YubiKey serial is shown by Detect, never typed from memory)`);
    }
  }
  return true;
}

export function loadEnvFile(envPath) {
  const p = envPath || process.env.SEAMS_ENV_FILE || `${homedir()}/.config/seams-poster/env`;
  const env = {};
  if (!existsSync(p)) return { path: p, missing: true, env };
  const mode = (statSync(p).mode & 0o777).toString(8);
  for (const line of readFileSync(p, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq < 0) continue;
    env[t.slice(0, eq)] = t.slice(eq + 1).trim();
  }
  return { path: p, missing: false, mode, env };
}

/** chmod-600 check is advisory for fake/test env, hard-fail for real env paths. */
export function envPermsWarn({ path, mode, missing }, { allowLoose = false } = {}) {
  if (missing) return ["env file missing: " + path];
  if (allowLoose) return [];
  if (mode !== "600" && mode !== "400") return [`env file ${path} has mode ${mode}; expected 600 - fix with chmod 600`];
  return [];
}
