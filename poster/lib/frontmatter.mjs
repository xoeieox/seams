// Minimal frontmatter parser for the canonical post format (spec §3).
// Supports: `key: value` scalars (optionally quoted), `key: >-` folded blocks,
// `key: [a, b]` flow sequences. No YAML dependency - deliberately tiny.
// Errors (fail-closed): missing frontmatter block, missing required keys.

const REQUIRED = ["title", "date", "slug", "tags", "short", "canonical_url", "canonical_kind"];

export function parseFrontmatter(text) {
  const src = text.replace(/^\uFEFF/, "");
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?/.exec(src);
  if (!m) throw new Error("frontmatter: file must open with a --- delimited frontmatter block");
  const data = {};
  const lines = m[1].split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    i++;
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const kv = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(line);
    if (!kv) throw new Error(`frontmatter: unparseable line: ${JSON.stringify(line)}`);
    const key = kv[1];
    let val = kv[2];
    if (val === ">-" || val === ">" || val === "|" || val === "|-") {
      // folded/literal block: consume indented lines
      const parts = [];
      while (i < lines.length && (/^\s+\S/.test(lines[i]) || !lines[i].trim())) {
        parts.push(lines[i].trim());
        i++;
      }
      const joined = parts.filter(Boolean).join(val.startsWith(">") ? " " : "\n");
      data[key] = joined;
      continue;
    }
    if (val.startsWith("[")) {
      const inner = val.replace(/^\[/, "").replace(/\]\s*$/, "");
      data[key] = inner.split(",").map((s) => stripQuotes(s.trim())).filter(Boolean);
      continue;
    }
    data[key] = stripQuotes(val.trim());
  }
  for (const k of REQUIRED) {
    if (data[k] === undefined || data[k] === "" || (Array.isArray(data[k]) && data[k].length === 0)) {
      throw new Error(`frontmatter: missing required key \`${k}\``);
    }
  }
  if (!["repo", "room", "node"].includes(data.canonical_kind)) {
    throw new Error(`frontmatter: canonical_kind must be repo|room|node, got ${JSON.stringify(data.canonical_kind)}`);
  }
  const body = src.slice(m[0].length).replace(/^\r?\n/, "");
  return { data, body };
}

function stripQuotes(s) {
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return s.slice(1, -1);
  return s;
}
