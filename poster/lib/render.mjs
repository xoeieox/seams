// Deterministic per-target rendering (spec §1.7, §6.3). Silent auto-truncation is
// banned: an over-limit body without `short` is an `error` naming the fix.
//
// Rules:
//  - reddit:    title + full markdown body, frontmatter stripped.
//  - fediverse: `short` + canonical link (always the preferred form); if `short`
//               is missing and body exceeds the char limit -> RenderError (fix named).
//               If body fits the limit, body+link (no truncation) is allowed.
//  - nostr:     title + blank line + full body as plain text when body <= 1000
//               chars, else `short` + canonical link.
//
// charLen counts Unicode codepoints (documented approximation of platform counts).

export class RenderError extends Error {
  constructor(target, message) {
    super(`[${target}] ${message}`);
    this.target = target;
    this.renderError = true;
  }
}

export function charLen(s) {
  return Array.from(s).length;
}

export function renderAll({ data, body }, config) {
  const link = data.canonical_url;
  const out = {};
  out.reddit = renderReddit(data, body);
  out.fediverse = renderFediverse(data, body, link, config?.fediverse?.max_toot_chars ?? 500);
  out.nostr = renderNostr(data, body, link);
  return out;
}

export function renderReddit(data, body) {
  return `# ${data.title}\n\n${body.trim()}\n`;
}

export function renderFediverse(data, body, link, maxChars) {
  const short = data.short;
  const tail = `\n\n${link}`;
  if (typeof short === "string" && short.trim()) {
    const text = `${short.trim()}${tail}`;
    if (charLen(text) > maxChars) {
      throw new RenderError("fediverse",
        `short+link is ${charLen(text)} chars, over the ${maxChars}-char limit. Fix: shorten \`short:\` in the frontmatter (must be <= ${maxChars - charLen(link) - 2} chars). No silent truncation.`);
    }
    return text;
  }
  // no short: allowed only when body itself fits
  const candidate = `${body.trim()}${tail}`;
  if (charLen(candidate) > maxChars) {
    throw new RenderError("fediverse",
      `body is ${charLen(candidate)} chars with link, over the ${maxChars}-char limit, and frontmatter has no \`short:\`. Fix: add a \`short: >-\` field (<= ${maxChars - charLen(link) - 2} chars). No silent truncation.`);
  }
  return candidate;
}

export function renderNostr(data, body, link) {
  const plain = body.trim();
  if (charLen(plain) <= 1000) {
    return `${data.title}\n\n${plain}`;
  }
  if (typeof data.short === "string" && data.short.trim()) {
    return `${data.title}\n\n${data.short.trim()}\n\n${link}`;
  }
  throw new RenderError("nostr",
    `body is ${charLen(plain)} chars (> 1000) and frontmatter has no \`short:\` for the link fallback. Fix: add \`short: >-\` or shorten the body.`);
}
