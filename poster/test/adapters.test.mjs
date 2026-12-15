import { test } from "node:test";
import assert from "node:assert/strict";
import { reddit } from "../lib/reddit.mjs";
import { fediverse } from "../lib/fediverse.mjs";
import { nostr, skFromEnv } from "../lib/nostr.mjs";
import { verifyEvent } from "nostr-tools/pure";

const env = {
  REDDIT_CLIENT_ID: "FAKE-CID",
  REDDIT_CLIENT_SECRET: "FAKE-CSEC",
  REDDIT_USERNAME: "fake-user",
  REDDIT_PASSWORD: "FAKE-p…d-9",
  FEDIVERSE_TOKEN: "FAKE-r…ken",
  NOSTR_PRIVATE_KEY: "07ce172b7afd5aed1ac6502c0fe95f9897171823b84c0f8ec21ec639676d9137",
};
const config = {
  reddit: { default_subreddit: "r/test" },
  fediverse: { instance_url: "https://fb.test", max_toot_chars: 500 },
  nostr: { relays: ["wss://r1.test", "wss://r2.test"] },
};
const data = { title: "T", short: "S", tags: ["shapes"], canonical_url: "https://x.test/p.md", subreddit: null };
const rendered = { reddit: "R-body", fediverse: "S\n\nhttps://x.test/p.md", nostr: "T\n\nbody" };

function noNetwork() {
  const orig = globalThis.fetch;
  const hits = [];
  globalThis.fetch = (...a) => { hits.push(a); throw new Error("network attempted from a dry-run path!"); };
  return { hits, restore: () => { globalThis.fetch = orig; } };
}

test("FAIL-CLOSED: every plan() path opens zero sockets (fetch guard armed)", async () => {
  const g = noNetwork();
  try {
    const r1 = await reddit.plan({ env, config, data, rendered });
    const r2 = fediverse.plan({ env, config, rendered });
    const r3 = await nostr.plan({ env, config, data, rendered, dryRun: true, secretKeyOverride: new Uint8Array(32).fill(9) });
    assert.ok(r1.wireCalls.length === 2 && r2.wireCalls.length === 1 && r3.wireCalls.length === 2);
  } finally { g.restore(); }
  assert.deepEqual(g.hits, [], "no adapter plan may call fetch");
});

test("reddit: missing creds => skipped (optional target), never a failure", () => {
  const r = reddit.plan({ env: {}, config, data, rendered });
  assert.match(r.skipped, /^missing credentials/);
});

test("reddit: no subreddit => error naming the fix", () => {
  const r = reddit.plan({ env, config: { ...config, reddit: {} }, data: { ...data, subreddit: null }, rendered });
  assert.match(r.error, /no subreddit/);
});

test("reddit wire call: submit shape + no secret values in the printed preview", async () => {
  const { wireCalls } = await reddit.plan({ env, config, data, rendered });
  const submit = wireCalls[1];
  assert.equal(submit.method, "POST");
  assert.equal(submit.url, "https://oauth.reddit.com/api/submit");
  assert.equal(submit.body.sr, "r/test");
  assert.equal(submit.body.kind, "self");
  assert.equal(submit.body.title, "T");
  assert.equal(submit.body.text, "R-body");
  const dump = JSON.stringify(wireCalls);
  for (const secret of [env.REDDIT_CLIENT_ID, env.REDDIT_CLIENT_SECRET, env.REDDIT_USERNAME, env.REDDIT_PASSWORD]) {
    assert.ok(!dump.includes(secret), `wire-call preview must not carry secret value: ${secret}`);
  }
  assert.match(dump, /REDACTED/);
});

test("reddit live: definitive 403 -> error; timeout -> uncertain (never auto-retried)", async () => {
  const res403 = await reddit.live({
    env, config, data, rendered,
    fetchImpl: async (url) => url.includes("access_token")
      ? { ok: true, json: async () => ({ access_token: "t" }) }
      : { ok: false, status: 403, text: async () => "banned" },
  });
  assert.equal(res403.status, "error");
  const resTimeout = await reddit.live({
    env, config, data, rendered, timeoutMs: 10,
    fetchImpl: async (url) => { if (url.includes("access_token")) return { ok: true, json: async () => ({ access_token: "t" }) }; return new Promise(() => {}); },
  });
  assert.equal(resTimeout.status, "uncertain");
});

test("reddit live: 401 triggers exactly one re-mint then error", async () => {
  let mints = 0, submits = 0;
  const res = await reddit.live({
    env, config, data, rendered,
    fetchImpl: async (url) => {
      if (url.includes("access_token")) { mints++; return { ok: true, json: async () => ({ access_token: `t${mints}` }) }; }
      submits++; return { ok: false, status: 401, text: async () => "unauthorized" };
    },
  });
  assert.equal(res.status, "error");
  assert.equal(mints, 2, "one mint + one re-mint, no more");
  assert.equal(submits, 2);
});

test("fediverse: missing token => skipped with mint hint; wire call shape; token never printed", () => {
  assert.match(fediverse.plan({ env: {}, config, rendered }).skipped, /mint a token/);
  const { wireCalls } = fediverse.plan({ env, config, rendered });
  assert.equal(wireCalls[0].url, "https://fb.test/api/v1/statuses");
  assert.equal(wireCalls[0].body.status, rendered.fediverse);
  assert.equal(wireCalls[0].body.visibility, "public");
  const dump = JSON.stringify(wireCalls);
  assert.match(dump, /REDACTED/);
  assert.ok(!dump.includes(env.FEDIVERSE_TOKEN), "bearer token value must never appear in wire-call preview");
});

test("fediverse live: 401 => error + doctor hint; timeout => uncertain", async () => {
  const r1 = await fediverse.live({ env, config, rendered, fetchImpl: async () => ({ ok: false, status: 401, text: async () => "" }) });
  assert.equal(r1.status, "error");
  assert.match(r1.error, /doctor/);
  const r2 = await fediverse.live({ env, config, rendered, timeoutMs: 10, fetchImpl: () => new Promise(() => {}) });
  assert.equal(r2.status, "uncertain");
});

test("nostr: plan signs a real kind-1 event (throwaway key) and per-relay wire messages match spec", async () => {
  const { wireCalls, event } = await nostr.plan({ env, config, data, rendered, dryRun: true, secretKeyOverride: new Uint8Array(32).fill(7) });
  assert.equal(event.kind, 1);
  assert.match(event.id, /^[0-9a-f]{64}$/);
  assert.equal(verifyEvent(event), true, "plan event must be a valid schnorr-signed event");
  assert.deepEqual(event.tags.filter((t) => t[0] === "t").map((t) => t[1]), ["shapes"]);
  assert.equal(wireCalls.length, config.nostr.relays.length);
  assert.deepEqual(wireCalls[0].message[0], "EVENT");
  assert.equal(wireCalls[0].message[1], event.id);
});

test("nostr: missing relays config => skipped, no throw (fail closed)", async () => {
  const r = await nostr.plan({ env, config: { nostr: {} }, data, rendered, dryRun: true, secretKeyOverride: new Uint8Array(32).fill(1) });
  assert.match(r.skipped, /config\.nostr\.relays/);
});

test("nostr: bad NOSTR_PRIVATE_KEY rejected; hex accepted", async () => {
  await assert.rejects(() => skFromEnv("garbage-not-hex-nor-nsec"), /neither 64-hex nor a valid nsec/);
  const sk = await skFromEnv("07ce172b7afd5aed1ac6502c0fe95f9897171823b84c0f8ec21ec639676d9137");
  assert.equal(sk.length, 32);
});
