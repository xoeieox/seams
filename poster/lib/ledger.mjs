// Append-only JSONL ledger (spec §4). Rows are only ever appended - no UPDATE,
// no DELETE, no rewrite. Row-kind discriminator law (decision/seams-staterows-
// discriminator-and-digest-2026-11-24): kind is exactly "canonical" or
// "social-state". One-way reference rule: social-state rows may pin content_id;
// canonical rows never reference platform state (state_digest never in a
// content_id-shaped field; the deposit row's platforms map is pointer-pure URLs
// /event-ids per the spec's own deposit-row shape).
//
// Phase law (Erah, 2026-12-06): this phase writes ONLY the TEST ledger. The live
// ledger path exists in code but dry runs can only reach the test ledger, and
// live publishing is additionally gated (see poster.mjs liveGate).

import { appendFileSync, readFileSync, existsSync, realpathSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export const LEDGER_V = 1;

// A6 ledger-parsing hardening (sec#5): the ledger is the tamper-evidence root;
// its own bytes are parsed untrusted.
//   - JSON.parse reviver drops __proto__ (prototype pollution) and ANY key that
//     starts with "__" (trusted field shadowing - __line was overridable).
//   - __line is attached NON-enumerably AFTER the parse, so a ledger line can
//     neither spoof nor overwrite it and JSON row dumps never carry it.
//   - line clamp: a line over 256 KiB is __malformed (absorbed, flagged for doctor).
export const LEDGER_MAX_LINE_BYTES = 256 * 1024;
function ledgerRowReviver(key, value) {
  if (typeof key === "string" && key.startsWith("__")) return undefined;
  return value;
}

function markRealpathSafePath(p) {
  // A6 realpath pinning: the ledger (and its containing dir) must not be a
  // symlink escape to an unexpected path - resolve once and keep the real path.
  try {
    const real = realpathSync(p);
    if (real !== p) {
      mkdirSync(dirname(p), { recursive: true });
    }
    return real;
  } catch {
    return p; // nonexistent path: no link to chase (append creates it fresh)
  }
}

export class Ledger {
  constructor(path) {
    this.path = markRealpathSafePath(path);
  }

  append(row) {
    const enriched = { v: LEDGER_V, ...row };
    validateRow(enriched);
    appendFileSync(this.path, JSON.stringify(enriched) + "\n", { mode: 0o644 });
    return enriched;
  }

  rows() {
    if (!existsSync(this.path)) return [];
    return readFileSync(this.path, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l, idx) => {
        if (Buffer.byteLength(l, "utf8") > LEDGER_MAX_LINE_BYTES) {
          return nonEnumerableLine(idx + 1, { __malformed: l.slice(0, 120) + "...[line clamped >256KiB]" });
        }
        try {
          const parsed = JSON.parse(l, ledgerRowReviver);
          if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("row is not a JSON object");
          }
          return nonEnumerableLine(idx + 1, parsed);
        } catch {
          return nonEnumerableLine(idx + 1, { __malformed: l.slice(0, 120) + (l.length > 120 ? "..." : "") });
        }
      });
  }

  resultsFor(contentId) {
    return this.rows().filter((r) => r.type === "result" && r.content_id === contentId);
  }

  /** (content_id, target) pairs that already reached a terminal-good state. */
  completedTargets(contentId, { dryRun }) {
    const done = new Set();
    for (const r of this.resultsFor(contentId)) {
      if (!!r.dry_run === !!dryRun && (r.status === "ok" || r.status === "simulated" || r.status === "skipped")) done.add(r.target);
    }
    return done;
  }

  hasDeposit(contentId, { dryRun }) {
    return this.rows().some((r) => r.type === "deposit" && r.content_id === contentId && !!r.dry_run === !!dryRun);
  }

  scan() {
    const problems = [];
    const rows = this.rows();
    rows.forEach((r, i) => {
      const where = `line ${r.__line ?? i + 1}`;
      if (r.__malformed) { problems.push(`${where}: malformed JSON`); return; }
      try { validateRow(r, { lenientMalformedOk: true }); } catch (e) { problems.push(`${where}: ${e.message}`); }
    });
    return { count: rows.length, problems };
  }
}

// A6 per-(kind,type) top-level key allowlist: a tampered/hand-edited ledger line
// cannot inject steering fields outside the row shapes the tool itself writes.
// (v/kind/type/ts/content_id are universal; dry_run is the TEST/live mode flag.)
const ROW_KEY_ALLOWLIST = {
  "canonical|intent": new Set(["v", "kind", "type", "ts", "content_id", "file", "title", "targets", "firing", "signed_payload", "signature", "signature_pubkey", "signature_tier", "key_source", "key_pubkey_fingerprint", "dry_run"]),
  "canonical|deposit": new Set(["v", "kind", "type", "ts", "content_id", "title", "tags", "canonical", "deposit_artifact", "canonical_verified", "platforms", "supersedes", "signature", "signature_pubkey", "signature_alg", "signature_tier", "signed_payload_sha256", "key_source", "key_pubkey_fingerprint", "dry_run"]),
  "canonical|state-snapshot": new Set(["v", "kind", "type", "ts", "content_id", "state_digest", "note"]),
  // B4 fail-closed refusal row (seams-poster-two-phase-confirm-v0): a verify-before-fire mismatch or
  // an unpinned fingerprint lands this row and stops - the fire never half-happens. Public facts
  // only (ids, digests, the offending pubkey/fingerprint); never payload bytes, never a PIN.
  "canonical|refusal": new Set(["v", "kind", "type", "ts", "content_id", "file", "reason", "stage", "signature_pubkey", "key_pubkey_fingerprint", "digest", "dry_run"]),
  "social-state|result": new Set(["v", "kind", "type", "ts", "content_id", "target", "status", "url", "event_id", "error", "attempt", "subreddit", "wire_call_count", "dry_run"]),
  "social-state|retract": new Set(["v", "kind", "type", "ts", "content_id", "target", "note"]),
};

function nonEnumerableLine(lineNo, obj) {
  return Object.defineProperty(obj, "__line", { value: lineNo, enumerable: false, writable: true, configurable: true });
}

export function validateRow(row) {
  if (row.v === undefined) throw new Error("row missing v");
  if (!["canonical", "social-state"].includes(row.kind)) throw new Error(`row kind must be canonical|social-state, got ${JSON.stringify(row.kind)}`);
  if (!["intent", "result", "deposit", "retract", "state-snapshot", "refusal"].includes(row.type)) throw new Error(`unknown row type ${JSON.stringify(row.type)}`);
  if (!row.ts) throw new Error("row missing ts");
  if (!row.content_id || !/^[0-9a-f]{64}$/.test(row.content_id)) throw new Error("row content_id must be 64-hex");
  // A6: unknown top-level keys are rejected - row shapes are closed vocabulary.
  const allow = ROW_KEY_ALLOWLIST[`${row.kind}|${row.type}`];
  if (allow) {
    const unknown = Object.keys(row).filter((k) => !allow.has(k) && !k.startsWith("__"));
    if (unknown.length) throw new Error(`row has unknown key(s) for ${row.kind}/${row.type}: ${unknown.join(", ")}`);
  }
  // one-way reference rule: canonical rows never carry platform state or state digests
  if (row.kind === "canonical") {
    for (const banned of ["state_digest", "platform_state"]) {
      if (banned in row) throw new Error(`canonical row must not carry ${banned}`);
    }
    if (row.type === "intent" && (row.url || row.event_id)) throw new Error("intent row must not carry platform state");
  }
  if (row.kind === "social-state" && row.type === "result") {
    if (!["ok", "error", "uncertain", "skipped", "simulated"].includes(row.status)) throw new Error(`bad result status ${JSON.stringify(row.status)}`);
  }
  // named-digest contract: state digests live in their own field, never content_id-shaped
  if (row.state_digest !== undefined && !/^[0-9a-f]{64}$/.test(row.state_digest)) {
    throw new Error("state_digest must be 64-hex in its own field");
  }
  return true;
}
