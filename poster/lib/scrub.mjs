// B2 (sec#7): one shared scrub for ANY string that reaches the append-only ledger
// from the wire/error channel. The plan-path redaction list covers wire previews,
// but live error rows (nostr relay errors, reddit/fediverse response bodies) were
// appended verbatim - a hostile relay echoing request material (bearer, key
// strings) into an error would poison the ledger permanently.
//
// Behavior: clamp to 300 bytes first (bounds the channel), then strip anything
// secret-shaped the process can see:
//   - exact values of known secret env vars (when present at call time)
//   - generic credential-shaped strings: Bearer/Basic schemes, hex secrets >= 32
//     bytes that look like key material in a key-ish context, PEM blocks.
// Redaction replaces the SECRET PORTION ONLY (provenance-neutral "[REDACTED]"),
// keeping the diagnostic shape of the error.
export const SCRUB_CLAMP = 300;

const SECRET_ENV_KEYS = [
  "SEAMS_SIGNING_KEY_PEM", "SEAMS_SIGNING_KEY_FILE", "SEAMS_SIGNING_KEY",
  "NOSTR_PRIVATE_KEY", "NSEC",
  "FEDIVERSE_TOKEN", "REDDIT_TOKEN",
  "REDDIT_CLIENT_ID", "REDDIT_CLIENT_SECRET", "REDDIT_USERNAME", "REDDIT_PASSWORD",
];

export function scrub(s) {
  if (s === null || s === undefined) return s;
  let out = String(s);
  if (out.length > SCRUB_CLAMP) out = out.slice(0, SCRUB_CLAMP) + `...[clamped ${SCRUB_CLAMP}B]`;
  // exact secret values first (longest first so overlaps collapse)
  const secrets = [];
  for (const k of SECRET_ENV_KEYS) {
    const v = process.env[k];
    if (v && String(v).length >= 8) secrets.push(String(v));
  }
  secrets.sort((a, b) => b.length - a.length);
  for (const v of secrets) out = out.split(v).join("[REDACTED:secret]");
  // scheme-bearing credentials
  out = out.replace(/(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]");
  // PEM material
  out = out.replace(/-----[A-Z ]*(BEGIN|END)[A-Z ]*-----[^"'\s]*/g, "[REDACTED:PEM]");
  // nsec/bech32-style key prefixes (nostr secret keys)
  out = out.replace(/\bnsec1[0-9a-z]{20,}/gi, "[REDACTED:nsec]");
  // long hex blobs that are likely key material when labeled as a key/priv/secret
  out = out.replace(/([0-9a-f]{64})/gi, (m, hex, off, str) => {
    const before = str.slice(Math.max(0, off - 40), off).toLowerCase();
    if (/priv|secret|key|token|nsec/.test(before)) return "[REDACTED:hex-secret]";
    return m; // 64-hex may be a content_id/event id - keep it (it is public)
  });
  return out;
}
