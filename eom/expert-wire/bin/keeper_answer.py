#!/usr/bin/env python3
"""keeper_answer - the keeper lane's corpus-index reader (component B support, SPEC-wire §6).

Answer generation is the keeper lane reading the corpus index; the index layer IS the scope
boundary (§2). v0 reader: FTS over the estate mem.db corpus (BRIX) + cited-region grep of the
vault, returning hits with corpus path + content hash (citations on every claim, §3 voice rules).
Absence is a first-class answer: "the corpus does not hold this" (§3), returned as hits=[].

The answer ARTIFACT is written by the caller to the cited-region home under keeper custody on
BRIX (§4.2); this module returns the artifact text + citations, never the home itself.
"""
import hashlib, json, subprocess, sys


def mem_fts(query, limit=5):
    """FTS over the estate corpus (mem.db on BRIX). Returns [{key, snippet}]."""
    q = query.replace("'", "''")
    cmd = (f"ssh jellyfish@100.100.52.102 \"sqlite3 /data/memory/mem.db "
           f"'SELECT key, snippet(memories_fts, 1, \"[\", \"]\", \"…\", 12) FROM memories_fts "
           f"WHERE memories_fts MATCH \\\"{q}\\\" LIMIT {limit}'\"")
    try:
        out = subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=20).stdout
    except Exception:
        return []
    hits = []
    for line in out.strip().splitlines():
        if "|" in line:
            k, snip = line.split("|", 1)
            hits.append({"key": k, "snippet": snip})
    return hits


def vault_grep(term, limit=3):
    """Cited-region grep of the vault (inertia-vault-working on BRIX)."""
    cmd = (f"ssh jellyfish@100.100.52.102 \"grep -ril '{term}' /data/git/inertia-vault-working "
           f"2>/dev/null | head -{limit}\"")
    try:
        out = subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=20).stdout
    except Exception:
        return []
    return [p.strip() for p in out.splitlines() if p.strip()]


def cite(path_or_key, content):
    """Citation = corpus path + content hash (§3: cites sources on every claim)."""
    return {"path": path_or_key, "content_sha256": hashlib.sha256(content.encode()).hexdigest()}


def answer(question, corpus_head_ref):
    """Keeper-lane answer from the corpus index. Returns
    {question, corpus_head_ref, hits, citations, artifact_text, absent}."""
    hits = mem_fts(question)
    citations = [cite(h["key"], h["snippet"]) for h in hits]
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
