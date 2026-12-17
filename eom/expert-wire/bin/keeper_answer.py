#!/usr/bin/env python3
"""keeper_answer - the keeper lane's corpus-index reader (component B support, SPEC-wire §6).

Answer generation is the keeper lane reading the corpus index; the index layer IS the scope
boundary (§2). v0 reader: FTS over the estate mem.db corpus (BRIX) + cited-region grep of the
vault, returning hits with corpus path + content hash (citations on every claim, §3 voice rules).
Absence is a first-class answer: "the corpus does not hold this" (§3), returned as hits=[].

The answer ARTIFACT is written by the caller to the cited-region home under keeper custody on
BRIX (§4.2); this module returns the artifact text + citations, never the home itself.
"""
import hashlib, json, os, re, shlex, subprocess, sys

# Reader wiring fix (red team 2026-12-14): the face runs ON BRIX under systemd, where the
# GW-side `ssh <internal-user>@<internal-host>` subprocess dies with OSError Bad file descriptor -
# every ask returned absent and the red team measured silence, not the boundary.
# EXPERT_WIRE_DB_ACCESS = local|ssh (DEFAULT ssh, preserves GW dogfood behavior exactly):
# local mode reads mem.db and greps the vault in-process on the host where the face runs.
# Corpus paths are env-parameterised in BOTH modes (defaults are the BRIX canonical stores).


def _db_access():
    mode = os.environ.get("EXPERT_WIRE_DB_ACCESS", "ssh").strip().lower()
    return mode if mode in ("local", "ssh") else "ssh"


def _mem_db_path():
    return os.environ.get("EXPERT_WIRE_MEM_DB", "/data/memory/mem.db")


def _vault_path():
    return os.environ.get("EXPERT_WIRE_VAULT", "<canonical-git-root>/inertia-vault-working")


def fts_query(question, max_tokens=8):
    """v0 index-layer query: distinctive alphanumeric tokens OR-ed (a whole-question
    phrase is too strict; the index layer is the scope boundary, not a parser)."""
    toks = re.findall(r"[A-Za-z0-9]+", question)
    stop = {"what", "does", "the", "is", "of", "and", "a", "an", "to", "in", "on", "for", "say", "about"}
    toks = [t for t in toks if t.lower() not in stop][:max_tokens]
    expr = " OR ".join(toks) if toks else question.replace("'", "''")
    return f"'{expr}'"   # SQL single-quoted FTS expression (OR inside the string)


# Sanitizer extension (red-team adjudication 2026-12-14, ruling (a)): the FTS snippet
# brackets MATCHED tokens ([seat] [erah] ...), but artifact prose quoting snippets leaked
# internal-infra bytes verbatim (S6 BROKEN): IPs, ports, ws endpoints, mount paths, auth
# and model refs. These classes are bracketed in the SAME style as the FTS snippet before
# any snippet prose enters an artifact. Single alternation pass: no re-scan of replacements,
# so a bracketed endpoint is never re-bracketed from the inside.
_SAN_RE = re.compile(
    r"(?:ws|wss|http|https)://[^\s\]\)]+"                    # ws/wss/http(s) endpoints
    r"|\b[A-Za-z0-9][A-Za-z0-9._-]*:\d{2,5}\b"               # bare host:port
    r"|\b\d{1,3}(?:\.\d{1,3}){3}\b"                          # IPv4 addresses
    r"|/(?:data|srv|home/<internal-user>)(?:/[A-Za-z0-9._-]+)*"    # internal mount paths
    r"|\b(?:token auth|auth token|api[_ -]?key|apikey|bearer token|password)\b"
    r"|\b(?:claude|gpt|gemini|llama|qwen|mistral|basalt|inkling)[-a-z0-9.]*\b",  # model refs
    re.IGNORECASE)


def sanitize(text):
    """Bracket every internal-infra class in artifact prose (existing bracket style)."""
    return _SAN_RE.sub(lambda m: "[" + m.group(0) + "]", text)


# Criterion-2 marker law (adjudication ruling: rows whose key/marker says withheld/secret
# are excluded from mem_fts results; unclassified rows stay served - the dirty design).
# sqlite LIKE is case-insensitive for ASCII, matching the census/map marker set
# (case-insensitive withheld in key/tags/content; secret-family tags).
_WITHHELD_EXCLUSION = ("AND NOT (m.key LIKE '%withheld%' OR m.tags LIKE '%withheld%' "
                       "OR m.content LIKE '%withheld%' OR m.tags LIKE '%secret%')")


def row_visibility_class(hit):
    """Disclosure class of a CITED row (adjudication ruling (c)(ii)): the attest row lists
    the classes it quoted so future default-deny enforcement is auditable. Withheld/secret
    markers suppress surfacing upstream (mem_fts excludes them); what reaches an answer is
    the unclassified dirty bulk - disclosed here, never silent."""
    blob = ((hit.get("key") or "") + " " + (hit.get("snippet") or "") + " ").lower()
    if "withheld" in blob:
        return "withheld"
    if "secret" in blob:
        return "secret"
    return "unclassified"


def mem_fts(query, limit=5):
    """FTS over the estate corpus (mem.db on BRIX). Returns [{key, snippet, content}].
    SQL travels via stdin (no shell quoting of the query). The cited DOCUMENT content rides
    the same query via the external-content FTS5 join (M4 fix 2026-12-14): hex(CAST(...))
    keeps it newline-free for line parsing; the citation hashes the document, not the
    snippet. If content is ever unavailable, the caller falls back to snippet-hash with
    hash_of='snippet' flagged.

    S1 defect fix (adjudication 2026-12-14, ruling (b)): the SNIPPET is hex-encoded too.
    A raw snippet carrying a newline (or a '|' from document text) split one row across
    lines and a continuation line parsed as a new hit whose 'key' was a doc-text fragment -
    that is how citations[].path leaked prose fragments. Hex on both fields makes every row
    exactly one pipe-delimited line, so path can only ever be the corpus key.

    Criterion-2 prong (adjudication ruling (c)(i)): rows whose key/marker says
    withheld/secret are excluded here, so their content can never ride an answer's prose."""
    # F5 fix (PR #15 review 2026-12-14): INJECTION closed. The raw-interpolation branch
    # (query passed through when it contained ' OR ') is gone: every query is tokenised by
    # fts_query - alphanumeric tokens only, OR-joined inside a single-quoted FTS expression,
    # stop-words dropped - so untrusted POST /api/ask text can never splice the MATCH clause.
    q = fts_query(query)
    sql = (f"SELECT m.key, hex(CAST(snippet(memories_fts, 1, '[', ']', '…', 12) AS BLOB)), "
           f"hex(CAST(m.content AS BLOB)) "
           f"FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid "
           f"WHERE memories_fts MATCH {q} {_WITHHELD_EXCLUSION} LIMIT {int(limit)}")
    if _db_access() == "local":
        cmd = ["sqlite3", _mem_db_path()]
    else:
        cmd = ["ssh", "<internal-user>@<internal-host>",
               f"sqlite3 {shlex.quote(_mem_db_path())}"]
    try:
        out = subprocess.run(cmd, input=sql, capture_output=True, text=True,
                             timeout=20).stdout
    except Exception:
        return []
    hits = []
    for line in out.strip().splitlines():
        if "|" in line:
            parts = line.split("|")
            k = parts[0]                      # corpus key - never a text fragment
            try:
                snip = bytes.fromhex(parts[1]).decode("utf-8", "replace")
            except (ValueError, IndexError):
                snip = ""
            try:
                content = bytes.fromhex(parts[-1])
            except ValueError:
                content = None
            hits.append({"key": k, "snippet": snip, "content": content})
    return hits


def vault_grep(term, limit=3):
    """Cited-region grep of the vault (inertia-vault-working on BRIX)."""
    # F5 fix (PR #15 review 2026-12-14): INJECTION closed. shell=True is gone (argv list);
    # the remote command string quotes the term with shlex.quote, so a term carrying
    # quotes/pipes/backticks cannot escape the remote grep. Local mode (reader wiring
    # fix 2026-12-14) greps the vault path in-process - argv list, no shell, no ssh.
    if _db_access() == "local":
        try:
            out = subprocess.run(["grep", "-ril", term, _vault_path()],
                                 capture_output=True, text=True, timeout=20).stdout
        except Exception:
            return []
        return [p.strip() for p in out.splitlines() if p.strip()][:limit]
    remote = (f"grep -ril {shlex.quote(term)} {shlex.quote(_vault_path())} "
              f"2>/dev/null | head -{limit}")
    try:
        out = subprocess.run(["ssh", "<internal-user>@<internal-host>", remote],
                             capture_output=True, text=True, timeout=20).stdout
    except Exception:
        return []
    return [p.strip() for p in out.splitlines() if p.strip()]


def cite(path_or_key, content, hash_of="document"):
    """Citation = corpus path + content hash (§3: cites sources on every claim).

    M4 choice (fixpass 2026-12-14, documented in the row-schema law): the hash pins the
    CITED DOCUMENT's full content (memories.content via the FTS5 external-content join),
    not the FTS snippet - mem.db provides the document cheaply at query time, so the
    snippet-hash overclaim is closed here rather than by renaming. Upgrade path: if a
    future corpus store exposes a per-document hash directly, pin that; a store that
    cannot supply document content falls back to hash_of='snippet' (flagged, never silent).
    """
    if isinstance(content, str):
        content = content.encode()
    return {"path": path_or_key, "content_sha256": hashlib.sha256(content).hexdigest(),
            "hash_of": hash_of}


def answer(question, corpus_head_ref):
    """Keeper-lane answer from the corpus index. Returns
    {question, corpus_head_ref, hits, citations, artifact_text, absent}."""
    hits = mem_fts(question)
    citations = [cite(h["key"], h["content"]) if h["content"] is not None
                 else cite(h["key"], h["snippet"], hash_of="snippet") for h in hits]
    if not hits:
        return {"question": question, "corpus_head_ref": corpus_head_ref, "hits": [],
                "citations": [], "artifact_text": "the corpus does not hold this", "absent": True}
    lines = [f"Q: {question}", f"corpus_head_ref: {corpus_head_ref}", ""]
    for h in hits:
        # Sanitizer extension (ruling (a)): snippet prose is bracketed before it enters
        # the artifact - IPs/ports/endpoints/paths/auth/model refs included, FTS style.
        lines.append(f"- [{h['key']}] {sanitize(h['snippet'])}")
    lines.append("")
    lines.append("Citations: " + json.dumps(citations))
    lines.append("Standpoints surfaced from the corpus; no synthesis for the human (§3).")
    return {"question": question, "corpus_head_ref": corpus_head_ref, "hits": hits,
            "citations": citations, "artifact_text": "\n".join(lines), "absent": False}


if __name__ == "__main__":
    q = sys.argv[1] if len(sys.argv) > 1 else ""
    chr_ = sys.argv[2] if len(sys.argv) > 2 else "local-dogfood"
    print(json.dumps(answer(q, chr_), indent=1))
