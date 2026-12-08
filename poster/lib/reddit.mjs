// Reddit adapter (spec §6.1). Plain fetch; script-app password grant; bearer
// minted per run, never cached. FAIL-CLOSED: plan() performs zero network I/O
// and returns the exact wire calls that would fire; live() is only reachable
// through the gated live-publish path. Missing creds = target skipped with a
// `skipped` result row + doctor hint - never a run failure (Reddit is optional:
// registrations are reportedly approval-gated, [unverified] per spec).

const TOKEN_URL = "https://www.reddit.com/api/v1/access_token";
const SUBMIT_URL = "https://oauth.reddit.com/api/submit";

export const reddit = {
  name: "reddit",

  creds(env) {
    const { REDDIT_CLIENT_ID, REDDIT_CLIENT_SECRET, REDDIT_USERNAME, REDDIT_PASSWORD } = env;
    const missing = ["REDDIT_CLIENT_ID", "REDDIT_CLIENT_SECRET", "REDDIT_USERNAME", "REDDIT_PASSWORD"]
      .filter((k) => !env[k]);
    return { ok: missing.length === 0, missing };
  },

  /** Zero network. Returns {skipped} | {error} | {wireCalls, plan}. */
  plan({ env, config, data, rendered }) {
    const subreddit = data.subreddit || config.reddit?.default_subreddit;
    if (!subreddit) return { error: "reddit: no subreddit (post `subreddit:` frontmatter or config.reddit.default_subreddit)" };
    const c = this.creds(env);
    if (!c.ok) return { skipped: `missing credentials (${c.missing.join(", ")}) - register a script app at reddit.com/prefs/apps (approval-gated), then set them in the env file` };
    const ph = "<REDACTED:REDDIT_CLIENT_BEARER>";
    return {
      wireCalls: [
        {
          method: "POST", url: TOKEN_URL,
          note: "per-run token mint, never cached",
          headers: { Authorization: "Basic <REDACTED:REDDIT_CLIENT_ID:REDDIT_CLIENT_SECRET>", "Content-Type": "application/x-www-form-urlencoded" },
          body: { grant_type: "password", username: "<REDACTED:REDDIT_USERNAME>", password: "***" },
        },
        {
          method: "POST", url: SUBMIT_URL,
          headers: { Authorization: `Bearer ${ph}`, "Content-Type": "application/x-www-form-urlencoded" },
          body: { sr: subreddit, kind: "self", title: data.title, text: rendered.reddit },
        },
      ],
    };
  },

  /** LIVE only (gated). fetch injectable for tests. 401 -> one re-mint, then error. */
  async live({ env, config, data, rendered, fetchImpl = globalThis.fetch, timeoutMs = 20000 }) {
    const subreddit = data.subreddit || config.reddit?.default_subreddit;
    const mint = async () => {
      const auth = Buffer.from(`${env.REDDIT_CLIENT_ID}:${env.REDDIT_CLIENT_SECRET}`).toString("base64");
      const r = await withTimeout(fetchImpl(TOKEN_URL, {
        method: "POST",
        headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "password", username: env.REDDIT_USERNAME, password: env.REDDIT_PASSWORD }),
      }), timeoutMs);
      if (!r.ok) throw Object.assign(new Error(`reddit token mint failed: HTTP ${r.status}`), { definitive: r.status < 500 });
      const j = await r.json();
      if (!j.access_token) throw Object.assign(new Error("reddit token mint returned no access_token"), { definitive: true });
      return j.access_token;
    };
    let token;
    try { token = await mint(); } catch (e) { return { status: String(e.definitive) === "true" ? "error" : "uncertain", error: e.message }; }
    const submit = async (tok) => fetchImpl(SUBMIT_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ sr: subreddit, kind: "self", title: data.title, text: rendered.reddit }),
    });
    let r;
    try {
      r = await withTimeout(submit(token), timeoutMs);
      if (r.status === 401) { token = await mint(); r = await withTimeout(submit(token), timeoutMs); }
    } catch (e) { return { status: "uncertain", error: `reddit submit unconfirmed: ${e.message}` }; }
    if (!r.ok) return { status: "error", error: `reddit HTTP ${r.status}: ${(await r.text().catch(() => "")).slice(0, 300)}` };
    const j = await r.json().catch(() => ({}));
    const id = j?.json?.data?.id;
    const url = id ? `https://www.reddit.com${j.json.data.permalink ?? `/comments/${id}/`}` : null;
    if (!id) return { status: "uncertain", error: "reddit accepted submit but returned no post id" };
    return { status: "ok", url };
  },
};

async function withTimeout(p, ms) {
  let t;
  try {
    return await Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`timeout after ${ms}ms`)), ms); })]);
  } finally { clearTimeout(t); }
}
