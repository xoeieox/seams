// Banned-words lint hook point (task requirement 2026-12-06).
// The hook fires at stage AND publish over every rendered venue payload plus the
// canonical text. The banned-words LIST is pending Erah enumeration - until it is
// provided (config.banned_words: [...] or config.banned_words_file, one word/regex
// per line, '#' comments allowed) the hook runs in warn-only mode and reports
// "pending-enumeration". With a non-empty list, any hit fails closed: stage prints
// the hits, publish refuses until the copy is fixed.

import { readFileSync, existsSync } from "node:fs";

export function loadBannedWords(config, baseDir) {
  let words = Array.isArray(config.banned_words) ? [...config.banned_words] : [];
  const file = config.banned_words_file;
  if (file) {
    const p = file.startsWith("/") ? file : `${baseDir}/${file}`;
    if (existsSync(p)) {
      words = words.concat(
        readFileSync(p, "utf8").split("\n").map((l) => l.replace(/#.*$/, "").trim()).filter(Boolean)
      );
    }
  }
  return [...new Set(words)];
}

export function lintTexts(texts, words) {
  const hits = [];
  for (const w of words) {
    const re = new RegExp(`\\b${escapeRe(w)}\\b`, "i");
    for (const [venue, text] of Object.entries(texts)) {
      if (typeof text === "string" && re.test(text)) hits.push({ word: w, venue });
    }
  }
  return hits;
}

export function lintGate({ config, baseDir, texts, stage }) {
  const words = loadBannedWords(config, baseDir);
  if (words.length === 0) {
    return { ok: true, status: "pending-enumeration", hits: [], words: 0,
      note: "banned-words list pending Erah enumeration - hook active in warn-only mode" };
  }
  const hits = lintTexts(texts, words);
  if (hits.length) {
    return { ok: false, status: "violations", hits, words: words.length,
      note: `${stage}: ${hits.length} banned-word hit(s) - fix the copy, publish is refused` };
  }
  return { ok: true, status: "clean", hits: [], words: words.length, note: "lint clean" };
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
