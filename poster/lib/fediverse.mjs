// Fediverse adapter (spec §6.2). One call shape across Mastodon/GoToSocial/
// Pleroma: POST <instance>/api/v1/statuses with Bearer token. Char limit comes
// from config (doctor refreshes it from GET /api/v1/instance -> max_toot_chars;
// assume 500 on absence). No silent truncation - over-limit is an error naming
// the fix (enforced in render.mjs). 401 = revoked/expired token = error + doctor
// hint; headless re-auth is impossible by design (correct behavior, not a gap).
// FAIL-CLOSED: plan() is zero-network; live() is gated.

export const fediverse = {
  name: "fediverse",

  creds(env, config) {
    const missing = [];
    if (!env.FEDIVERSE_TOKEN) missing.push("FEDIVERSE_TOKEN");
    if (!config.fediverse?.instance_url) missing.push("config.fediverse.instance_url");
    return { ok: missing.length === 0, missing };
  },

  plan({ env, config, rendered }) {
    const c = this.creds(env, config);
    if (!c.ok) return { skipped: `missing configuration (${c.missing.join(", ")}) - mint a token via the instance web UI or \`poster mint-fediverse\`` };
    const base = config.fediverse.instance_url.replace(/\/+$/, "");
    return {
      wireCalls: [
        {
          method: "POST", url: `${base}/api/v1/statuses`,
          headers: { Authorization: "<REDACTED:FEDIVERSE_TOKEN>", "Content-Type": "application/json" },
          body: { status: rendered.fediverse, visibility: config.fediverse.visibility ?? "public" },
        },
      ],
    };
  },

  /** LIVE only (gated). */
  async live({ env, config, rendered, fetchImpl = globalThis.fetch, timeoutMs = 20000 }) {
    const base = config.fediverse.instance_url.replace(/\/+$/, "");
    let r;
    try {
      r = await withTimeout(fetchImpl(`${base}/api/v1/statuses`, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.FEDIVERSE_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ status: rendered.fediverse, visibility: config.fediverse.visibility ?? "public" }),
      }), timeoutMs);
    } catch (e) { return { status: "uncertain", error: `fediverse publish unconfirmed: ${e.message}` }; }
    if (r.status === 401) return { status: "error", error: "fediverse 401 - token revoked/expired; re-mint is an operator action (doctor: poster doctor)" };
    if (!r.ok) return { status: "error", error: `fediverse HTTP ${r.status}: ${(await r.text().catch(() => "")).slice(0, 300)}` };
    const j = await r.json().catch(() => ({}));
    if (!j?.id) return { status: "uncertain", error: "fediverse accepted status but returned no id" };
    return { status: "ok", url: j.url ?? `${base}/@me/${j.id}`, id: j.id };
  },

  /**
   * doctor (net): read instance char limit; 500 on absence.
   * B6 (cor#F4): the observed limit is PERSISTED to state/fe-limits.json and
   * renderAll consumes it - the static config value is a fallback only.
   */
  async charLimit({ env, config, fetchImpl = globalThis.fetch, persistTo }) {
    const base = config.fediverse.instance_url.replace(/\/+$/, "");
    let out;
    try {
      const r = await fetchImpl(`${base}/api/v1/instance`);
      if (!r.ok) out = { max_toot_chars: 500, source: "fallback(default)" };
      else {
        const j = await r.json().catch(() => ({}));
        const n = j?.configuration?.statuses?.max_characters || j?.max_toot_chars || 500;
        out = { max_toot_chars: Number(n) || 500, source: "instance" };
      }
    } catch {
      out = { max_toot_chars: 500, source: "fallback(default)" };
    }
    if (persistTo) {
      try {
        writeFileSync(persistTo, JSON.stringify({ max_toot_chars: out.max_toot_chars, source: out.source, instance: base, ts: new Date().toISOString() }, null, 2) + "\n");
        out.persisted = persistTo;
      } catch { /* persistence is best-effort; the limit itself still returned */ }
    }
    return out;
  },
};

// B6 state persistence helpers (hoisted imports)
import { writeFileSync, existsSync, readFileSync as _readFe } from "node:fs";

/** B6: load the persisted instance limit (state/fe-limits.json); fallback chain:
 *  persisted observed -> static config -> 500. */
export function loadFediverseLimit(config, stateFile) {
  try {
    if (stateFile && existsSync(stateFile)) {
      const j = JSON.parse(_readFe(stateFile, "utf8"));
      if (Number.isFinite(j.max_toot_chars) && j.max_toot_chars > 0) return { max_toot_chars: j.max_toot_chars, source: `observed(${j.source ?? "instance"})` };
    }
  } catch { /* corrupt file -> fall through */ }
  const cfg = config?.fediverse?.max_toot_chars;
  if (Number.isFinite(cfg) && cfg > 0) return { max_toot_chars: cfg, source: "config(static)" };
  return { max_toot_chars: 500, source: "fallback(default)" };
}

async function withTimeout(p, ms) {
  let t;
  try {
    return await Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`timeout after ${ms}ms`)), ms); })]);
  } finally { clearTimeout(t); }
}
