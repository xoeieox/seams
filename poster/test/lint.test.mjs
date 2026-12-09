import { test } from "node:test";
import assert from "node:assert/strict";
import { lintGate, lintTexts, loadBannedWords } from "../lib/lint.mjs";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const texts = { canonical: "the quick brown fox", reddit: "The QUICK fox jumps", nostr: "lazy dog", fediverse: "clean copy" };

test("empty banned list = hook active, warn-only (pending Erah enumeration)", () => {
  const r = lintGate({ config: { banned_words: [] }, baseDir: "/tmp", texts, stage: "stage" });
  assert.equal(r.ok, true);
  assert.equal(r.status, "pending-enumeration");
  assert.match(r.note, /pending Erah enumeration/);
});

test("non-empty list fails closed on any venue hit", () => {
  const r = lintGate({ config: { banned_words: ["quick"] }, baseDir: "/tmp", texts, stage: "publish" });
  assert.equal(r.ok, false);
  assert.equal(r.status, "violations");
  assert.deepEqual(r.hits.map((h) => h.venue).sort(), ["canonical", "reddit"]);
});

test("lint is case-insensitive and word-boundary", () => {
  assert.equal(lintTexts({ x: "QUICKen the quick" }, ["quick"]).length, 1);
  assert.equal(lintTexts({ x: "quick" }, ["qui"]).length, 0, "substring must not hit");
});

test("banned_words_file supported, comments stripped", () => {
  const dir = mkdtempSync(`${tmpdir()}/seams-lint-`);
  writeFileSync(`${dir}/bw.txt`, "# pending Erah enumeration\ndodgy\n# comment\nshoddy\n");
  const w = loadBannedWords({ banned_words_file: "bw.txt" }, dir);
  assert.deepEqual(w, ["dodgy", "shoddy"]);
});
