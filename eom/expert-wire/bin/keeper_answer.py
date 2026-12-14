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
# GW-side `ssh jellyfish@100.100.52.102` subprocess dies with OSError Bad file descriptor -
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
    return os.environ.get("EXPERT_WIRE_VAULT", "/data/git/inertia-vault-working")


def fts_query(question, max_tokens=8):
    """v0 index-layer query: distinctive alphanumeric tokens OR-ed (a whole-question
    phrase is too strict; the index layer is the scope boundary, not a parser)."""
    toks = re.findall(r"[A-Za-z0-9]+", question)
    stop = {"what", "does", "the", "is", "of", "and", "a", "an", "to", "in", "on", "for", "say", "about"}
    toks = [t for t in toks if t.lower() not in stop][:max_tokens]
    expr = " OR ".join(toks) if toks else question.replace("'", "''")
    return f"'{expr}'"   # SQL single-quoted FTS expression (OR inside the string)


def mem_fts(query, limit=5):
    """FTS over the estate corpus (mem.db on BRIX). Returns [{key, snippet, content}].
    SQL travels via stdin (no shell quoting of the query). The cited DOCUMENT content rides
    the same query via the external-content FTS5 join (M4 fix 2026-12-14): hex(CAST(...))
    keeps it newline-free for line parsing; the citation hashes the document, not the
    snippet. If content is ever unavailable, the caller falls back to snippet-hash with
    hash_of='snippet' flagged."""
    # F5 fix (PR #15 review 2026-12-14): INJECTION closed. The raw-interpolation branch
    # (query passed through when it contained ' OR ') is gone: every query is tokenised by
    # fts_query - alphanumeric tokens only, OR-joined inside a single-quoted FTS expression,
    # stop-words dropped - so untrusted POST /api/ask text can never splice the MATCH clause.
    q = fts_query(query)
    sql = (f"SELECT m.key, snippet(memories_fts, 1, '[', ']', '…', 12), "
           f"hex(CAST(m.content AS BLOB)) "
           f"FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid "
           f"WHERE memories_fts MATCH {q} LIMIT {limit}")
    if _db_access() == "local":
        cmd = ["sqlite3", _mem_db_path()]
    else:
        cmd = ["ssh", "jellyfish@100.100.52.102",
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
            k, snip, hexc = parts[0], parts[1], parts[-1]
            try:
                content = bytes.fromhex(hexc)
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
        out = subprocess.run(["ssh", "jellyfish@100.100.52.102", remote],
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
        lines.append(f"- [{h['key']}] {h['snippet']}")
    lines.append("")
    lines.append("Citations: " + json.dumps(citations))
    lines.append("Standpoints surfaced from the corpus; no synthesis for the human (§3).")
    return {"question": question, "corpus_head_ref": corpus_head_ref, "hits": hits,
            "citations": citations, "artifact_text": "\n".join(lines), "absent": False}


if __name__ == "__main__":
    q = sys.argv[1] if len(sys.argv) > 1 else ""
    chr_ = sys.argv[2] if len(sys.argv) > 2 else "local-dogfood"
    print(json.dumps(answer(q, chr_), indent=1))
