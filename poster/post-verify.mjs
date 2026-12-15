#!/usr/bin/env node
// post-verify.mjs - STANDALONE second-party ledger verifier (A5 / claims-F1).
//
// ZERO project imports: node:stdlib only. This is the second-party check - it
// re-verifies the whole ledger the way an independent party would, without
// trusting any function from the tool it audits:
//   - every deposit row: signature format, pubkey format, ed25519 signature
//     re-verified over a payload recovered from the intent row or the provenance
//     sidecar, signed_payload_sha256 agreement, tier agreement with the intent.
//   - every deposit artifact: re-hashed at its content_id.
//   - every signed venue hash: re-rendered from the artifact bytes with the
//     render rules re-implemented HERE (independent implementation, not imported).
//
// Usage: node post-verify.mjs [--ledger <ledger.jsonl>] [--artifacts <dir>]
// Exit 0 = all verified; exit 1 = any problem (problems listed).

import { readFileSync, existsSync } from "node:fs";
import { createHash, verify as cryptoVerify, createPublicKey } from "node:crypto";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const TOOL_DIR = resolve(dirname(fileURLToPath(import.meta.url)));

// ---------- args ----------
const args = process.argv.slice(2);
const argVal = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const LEDGER = resolve(argVal("--ledger", `${TOOL_DIR}/ledger.jsonl`));
const ARTIFACTS = resolve(argVal("--artifacts", `${TOOL_DIR}/test-artifacts`));

const sha256hex = (bufOrStr) => createHash("sha256").update(bufOrStr).digest("hex");
const problems = [];

// ---------- minimal frontmatter parser + renderer (INDEPENDENT re-implementation) ----------
function parseFrontmatter(text) {
  // matches lib/frontmatter.mjs: leading blank line stripped, --- delimited yaml
  const stripped = text.replace(/^\r?\n/, "");
  if (!stripped.startsWith("---")) throw new Error("no frontmatter");
  const end = stripped.indexOf("\n---", 3);
  if (end < 0) throw new Error("no frontmatter terminator");
  const yaml = stripped.slice(4, end);
  const body = stripped.slice(end + 4).replace(/^\r?\n/, "");
  const data = {};
  let key = null;
  let folded = "";
  for (const line of yaml.split("\n")) {
    if (/^\s+\S/.test(line) && key !== null) { // folded continuation
      folded += (folded ? " " : "") + line.trim();
      continue;
    }
    if (folded && key !== null) { data[key] = folded; folded = ""; key = null; }
    const m = line.match(/^([a-zA-Z_][\w-]*):\s*(.*)$/);
    if (!m) continue;
    const [, k, v] = m;
    if (v === ">-" || v === ">" || v === "|" || v === "|-") { key = k; folded = ""; continue; }
    let val = v.trim();
    if (val.startsWith("[") && val.endsWith("]")) {
      val = val.slice(1, -1).split(",").map((s) => s.trim()).filter(Boolean);
    } else if (/^-?\d+(\.\d+)?$/.test(val)) {
      val = Number(val);
    }
    data[k] = val;
  }
  if (folded && key !== null) data[key] = folded;
  return { data, body };
}

function charLen(s) { return Array.from(s).length; }

function renderAll(data, body, config) {
  const link = data.canonical_url;
  const maxChars = config?.fediverse?.max_toot_chars ?? 500;
  const reddit = `# ${data.title}\n\n${body.trim()}\n`;
  const short = data.short;
  let fediverse;
  const tail = `\n\n${link}`;
  if (typeof short === "string" && short.trim()) fediverse = `${short.trim()}${tail}`;
  else fediverse = `${body.trim()}${tail}`;
  const plain = body.trim();
  const nostr = charLen(plain) <= 1000
    ? `${data.title}\n\n${plain}`
    : (typeof data.short === "string" && data.short.trim() ? `${data.title}\n\n${data.short.trim()}\n\n${link}` : null);
  return { reddit, fediverse, nostr };
}

// ---------- main ----------
function readConfig() {
  try { return JSON.parse(readFileSync(`${TOOL_DIR}/config.json`, "utf8")); } catch { return {}; }
}

if (!existsSync(LEDGER)) { console.error(`post-verify: ledger not found: ${LEDGER}`); process.exit(1); }
const raw = readFileSync(LEDGER, "utf8").split("\n").filter((l) => l.trim());
const rows = [];
for (let i = 0; i < raw.length; i++) {
  try { rows.push({ line: i + 1, ...JSON.parse(raw[i]) }); }
  catch { problems.push(`line ${i + 1}: malformed JSON`); }
}

const config = readConfig();
const intents = new Map();
for (const r of rows) if (r.type === "intent") {
  if (!intents.has(r.content_id)) intents.set(r.content_id, []);
  intents.get(r.content_id).push(r);
}

const deposits = rows.filter((r) => r.type === "deposit");
for (const d of deposits) {
  const cid = d.content_id;
  const where = `line ${d.line} (deposit ${cid.slice(0, 12)})`;
  if (typeof d.signature !== "string" || !/^[0-9a-f]{128}$/.test(d.signature)) {
    problems.push(`${where}: signature missing or not 128 hex - UNSIGNED DEPOSIT REFUSED BY THIS VERIFIER`);
    continue;
  }
  if (typeof d.signature_pubkey !== "string" || !/^[0-9a-f]{64}$/.test(d.signature_pubkey)) {
    problems.push(`${where}: signature_pubkey missing/malformed`);
    continue;
  }
  if (typeof d.signed_payload_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(d.signed_payload_sha256)) {
    problems.push(`${where}: signed_payload_sha256 missing/malformed`);
    continue;
  }
  // recover the payload
  let payload = null, source = "";
  for (const it of intents.get(cid) ?? []) {
    if (it.signed_payload && sha256hex(it.signed_payload) === d.signed_payload_sha256) { payload = it.signed_payload; source = "intent row"; break; }
  }
  if (!payload) {
    const sidecar = `${ARTIFACTS}/${cid}.provenance.json`;
    if (existsSync(sidecar)) {
      try {
        const prov = JSON.parse(readFileSync(sidecar, "utf8"));
        if (prov.signed_payload && sha256hex(prov.signed_payload) === d.signed_payload_sha256) { payload = prov.signed_payload; source = "provenance sidecar"; }
      } catch (e) { problems.push(`${where}: sidecar unreadable (${e.message.slice(0, 80)})`); }
    }
  }
  if (!payload) { problems.push(`${where}: no payload matching signed_payload_sha256 - cannot verify`); continue; }
  // ed25519 verify (independent of lib/sign.mjs). A launcher-touch hardware-key row's signature is
  // over the RAW 32 DIGEST BYTES (sha256 of the payload), NOT the payload string - the digest seam
  // (zephyr sign-9a signs the digest). The offline verifier honors the same seam the poster verify
  // honors, so a genuine ceremony signature re-verifies here and a payload-string-only verifier
  // would wrongly refuse it.
  const isLauncherRow = d.signature_tier === "hardware-key" && d.key_source === "launcher-touch";
  let ok = false;
  try {
    const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(d.signature_pubkey, "hex")]);
    const pub = createPublicKey({ key: spki, format: "der", type: "spki" });
    const msg = isLauncherRow ? Buffer.from(sha256hex(payload), "hex") : Buffer.from(payload, "utf8");
    ok = cryptoVerify(null, msg, pub, Buffer.from(d.signature, "hex")) === true;
  } catch (e) { problems.push(`${where}: signature verify threw (${e.message.slice(0, 80)})`); continue; }
  if (!ok) { problems.push(`${where}: SIGNATURE INVALID${isLauncherRow ? " (over the raw digest bytes)" : " (over the payload string)"}`); continue; }
  // tier agreement
  const intent = (intents.get(cid) ?? []).find((it) => it.signature === d.signature);
  if (intent && intent.signature_tier !== d.signature_tier) {
    problems.push(`${where}: tier mismatch with intent row (${d.signature_tier} vs ${intent.signature_tier})`);
  }
  // artifact bytes
  const isTest = d.dry_run === true || d.deposit_artifact?.host === "test";
  const artPath = isTest ? `${ARTIFACTS}/${cid}.md` : d.deposit_artifact?.path;
  if (!artPath || !existsSync(artPath)) { problems.push(`${where}: artifact missing at ${artPath}`); continue; }
  const artSha = sha256hex(readFileSync(artPath));
  if (artSha !== cid) { problems.push(`${where}: artifact bytes do NOT hash to content_id (got ${artSha.slice(0, 12)})`); continue; }
  // venue hashes: re-render from artifact bytes with THIS verifier's own rules
  try {
    const pv = JSON.parse(payload);
    const { data, body } = parseFrontmatter(readFileSync(artPath, "utf8"));
    const rendered = renderAll(data, body, config);
    for (const [t, h] of Object.entries(pv.venues ?? {})) {
      if (rendered[t] === undefined) problems.push(`${where}: signed venue ${t} could not be re-rendered`);
      else if (sha256hex(rendered[t]) !== h) problems.push(`${where}: venue ${t} hash mismatch (signed ${h.slice(0, 12)} vs re-rendered ${sha256hex(rendered[t]).slice(0, 12)})`);
    }
  } catch (e) { problems.push(`${where}: payload venue check failed (${e.message.slice(0, 120)})`); }
}

const results = rows.filter((r) => r.type === "result");
console.log(`post-verify: ${raw.length} ledger lines, ${deposits.length} deposit row(s), ${results.length} result row(s), ledger=${LEDGER.replace(TOOL_DIR + "/", "")}`);
if (deposits.length === 0) console.log("post-verify: NOTE - no deposit rows in this ledger; signature checks vacuously clean");
if (problems.length) {
  console.log(`post-verify: FAIL - ${problems.length} problem(s):`);
  for (const p of problems) console.log(`  - ${p}`);
  process.exit(1);
}
console.log("post-verify: PASS - every signature re-verified (node:crypto, zero project imports), every artifact re-hashed at content_id, every signed venue hash matched an independent re-render");
process.exit(0);
