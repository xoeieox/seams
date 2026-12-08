import { test } from "node:test";
import assert from "node:assert/strict";
import { parseFrontmatter } from "../lib/frontmatter.mjs";
import { readFileSync } from "node:fs";

const post = readFileSync(new URL("../posts/2026-12-06-shapes-wedge-hello.md", import.meta.url), "utf8");
const long = readFileSync(new URL("./fixtures/2026-12-06-fixture-long.md", import.meta.url), "utf8");

test("parses canonical frontmatter: scalars, flow tags, folded short", () => {
  const { data, body } = parseFrontmatter(post);
  assert.equal(data.title, "Search by what you need, not by what someone named it");
  assert.equal(data.slug, "shapes-wedge-hello");
  assert.deepEqual(data.tags, ["shapes", "convention", "agent-search"]);
  assert.match(data.short, /shapes\.md/);
  assert.ok(!data.short.includes("\n"), "folded short must be single-line");
  assert.ok(body.startsWith("There is a quiet failure mode"), "body excludes frontmatter");
});

test("long fixture body exceeds 1000 chars (exercises nostr fallback)", () => {
  const { body } = parseFrontmatter(long);
  assert.ok(Array.from(body.trim()).length > 1000);
});

test("missing required key fails closed", () => {
  assert.throws(() => parseFrontmatter(post.replace(/canonical_url: .*\n/, "")), /missing required key `canonical_url`/);
});

test("no frontmatter block fails closed", () => {
  assert.throws(() => parseFrontmatter("just a body"), /must open with a --- delimited/);
});

test("bad canonical_kind rejected", () => {
  assert.throws(() => parseFrontmatter(post.replace("canonical_kind: room", "canonical_kind: vibes")), /canonical_kind must be repo\|room\|node/);
});
