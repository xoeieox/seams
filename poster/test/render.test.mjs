import { test } from "node:test";
import assert from "node:assert/strict";
import { renderReddit, renderFediverse, renderNostr, renderAll, charLen } from "../lib/render.mjs";

const data = { title: "T", short: "S", canonical_url: "https://x.test/p.md" };

test("reddit gets title + full markdown body", () => {
  const out = renderReddit(data, "**bold body**\nline");
  assert.match(out, /^# T\n\n/);
  assert.match(out, /\*\*bold body\*\*/);
});

test("fediverse: short + canonical link, within limit", () => {
  const out = renderFediverse(data, "body", data.canonical_url, 500);
  assert.equal(out, "S\n\nhttps://x.test/p.md");
});

test("fediverse: over-limit short is an error naming the fix - no silent truncation", () => {
  const longShort = "x".repeat(490);
  assert.throws(
    () => renderFediverse({ ...data, short: longShort }, "body", data.canonical_url, 500),
    (e) => e.renderError && e.target === "fediverse" && /Fix:/.test(e.message)
  );
});

test("fediverse: over-limit body WITHOUT short is an error naming the fix", () => {
  assert.throws(
    () => renderFediverse({ ...data, short: "" }, "y".repeat(600), data.canonical_url, 500),
    (e) => e.renderError && /no `short:`/.test(e.message)
  );
});

test("fediverse: body fits without short -> body + link (no truncation)", () => {
  const out = renderFediverse({ ...data, short: "" }, "short body", data.canonical_url, 500);
  assert.equal(out, "short body\n\nhttps://x.test/p.md");
});

test("nostr: body <=1000 -> title + full body plain text", () => {
  const out = renderNostr(data, "b".repeat(900), data.canonical_url);
  assert.ok(out.startsWith("T\n\nb"));
  assert.ok(!out.includes("https://x.test"));
});

test("nostr: long body falls back to short + link", () => {
  const out = renderNostr(data, "b".repeat(1200), data.canonical_url);
  assert.ok(out.startsWith("T\n\n"));
  assert.match(out, /S\n\nhttps:\/\/x\.test\/p\.md$/);
});

test("nostr: long body without short errors (no truncation)", () => {
  assert.throws(() => renderNostr({ ...data, short: "" }, "b".repeat(1200), data.canonical_url), (e) => e.renderError && e.target === "nostr");
});

test("renderAll produces all three venues deterministically", () => {
  const cfg = { fediverse: { max_toot_chars: 500 } };
  const a = renderAll({ data, body: "body text" }, cfg);
  const b = renderAll({ data, body: "body text" }, cfg);
  assert.deepEqual(a, b);
  assert.deepEqual(Object.keys(a).sort(), ["fediverse", "nostr", "reddit"]);
});

test("charLen counts codepoints, not UTF-16 units", () => {
  assert.equal(charLen("é𝄞"), 2);
});
