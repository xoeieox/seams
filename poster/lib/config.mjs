// Config + secrets loading (spec §1.10): non-secret config in config.json; all
// secrets in ONE chmod-600 env file OUTSIDE the tool dir (path via --env or
// SEAMS_ENV_FILE, default ~/.config/seams-poster/env). Nothing secret is ever
// written to the tool dir, the ledger, or a deposit artifact. Rehearsal/test fake
// credentials live in test/fake-env (not secrets - obviously-fake values).

import { readFileSync, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
