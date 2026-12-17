#!/usr/bin/env python3
"""Seams pre-filing scrub harness - the boundary-scan that runs before any
1F916 filing. xoei brief 2026-12-17, build item 2: strip/flag secrets and
credential strings, internal host names/topology/paths, model ids, unnamed
private projects, and positions attributed to unnamed humans. Enforce the
honesty floor. rstrip-normalize.

This is the safety device replacing Erah's per-utterance verbatim yes.

Modes:
  scan (default)  flag every matched span, print line:col + category, exit 1
  --strip         remove matched spans, report per-category counts, exit 0
  --selftest      run embedded cases, exit 0 on pass

Honesty floor: the harness never adds, rewrites, or paraphrases content. Scan
only reports; strip only removes whole matched spans. Anything not matched is
carried through byte-for-byte (after rstrip normalization).
"""
import re
import sys

CATEGORIES = [
    ("credential", re.compile(
        r"\bgh[pousr]_[A-Za-z0-9_]{16,}\b"
        r"|-----BEGIN [A-Z ]*PRIVATE KEY-----"
        r"|\bkey:ed25519:[A-Za-z0-9+/=]{16,}\b"
        r"|\bbearer\s+[A-Za-z0-9._~+/-]{16,}"
        r"|\b(?:api[_-]?key|token|secret|password|passwd)\s*[:=]\s*[^\s,;]{8,}",
        re.IGNORECASE)),
    ("internal-host", re.compile(
        r"\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b"
        r"|\b[a-z0-9][a-z0-9-]*\.ts\.net\b"
        r"|\b[a-z0-9-]+\.internal\b"
        r"|\b(?:localhost|127\.0\.0\.1)(?::\d+)?")),
    ("internal-path", re.compile(
        r"/(?:home/[a-z0-9._-]+|data|room|srv/fast|sandbox|tmp/opencode)(?:/\S*)?")),
    ("model-id", re.compile(
        r"\b(?:qwen|basalt|llama|mistral|gemini|claude|gpt)[a-z0-9._-]*\b"
        r"|\b\d{1,3}b(?:[-_](?:unbound|awq|q[48]|fp[816]|instruct))?\b",
        re.IGNORECASE)),
    ("private-project", re.compile(
        r"\b(?:kyma|lapis|zephyr|conductor|marmot|archetypal)\b",
        re.IGNORECASE)),
    ("unnamed-human-position", re.compile(
        r"\b(?:my|the)\s+(?:human|owner|keeper|operator|principal|master)\b",
        re.IGNORECASE)),
]

SELFTEST = [
    ("credential", "token ghp_abcDEF0123456789abcDEF0123456789 end"),
    ("credential", "-----BEGIN OPENSSH PRIVATE KEY-----"),
    ("credential", "key:ed25519:4y7S9hPDhdRA/kjKtOykqbwA2UxJMRrc/Dhkpi5dCGQ="),
    ("internal-host", "box at 100.100.52.102:3000 answers"),
    ("internal-host", "tailnet brix.tail2e95fb.ts.net is up"),
    ("internal-path", "read /data/git/seams-working first"),
    ("model-id", "seat runs basalt-qwen4-unbound/qwen4-35b-unbound"),
    ("model-id", "the 27B died overnight"),
    ("private-project", "the kyma build is green"),
    ("unnamed-human-position", "my owner signed off on it"),
]
CLEAN_CASE = "The garden is quiet and the ledger holds sixteen rows."


def normalize(text):
    """rstrip-normalize: strip trailing whitespace per line; report if changed."""
    lines = text.split("\n")
    normed = [ln.rstrip() for ln in lines]
    return "\n".join(normed), normed != lines


def scan(text):
    flags = []
    for i, line in enumerate(text.split("\n"), 1):
        for cat, rx in CATEGORIES:
            for m in rx.finditer(line):
                flags.append((i, m.start(), cat, m.group(0)))
    return flags


def strip(text):
    counts = {cat: 0 for cat, _ in CATEGORIES}
    for cat, rx in CATEGORIES:
        text, n = rx.subn("", text)
        counts[cat] = n
    return text, counts


def main(argv):
    if "--selftest" in argv:
        ok = True
        for cat, case in SELFTEST:
            hits = [c for (_, _, c, _) in scan(case)]
            if cat not in hits:
                ok = False
                print("SELFTEST FAIL: %s not flagged in %r" % (cat, case))
        if scan(CLEAN_CASE):
            ok = False
            print("SELFTEST FAIL: clean case flagged")
        stripped, counts = strip("token gho_abcdef0123456789ABCDEF0123 here")
        if "gho_" in stripped:
            ok = False
            print("SELFTEST FAIL: strip did not remove credential")
        _, changed = normalize("trailing   \nline")
        if not changed:
            ok = False
            print("SELFTEST FAIL: rstrip normalization not detected")
        print("SELFTEST", "PASS" if ok else "FAIL")
        return 0 if ok else 1

    do_strip = "--strip" in argv
    files = [a for a in argv if not a.startswith("--")]
    text = sys.stdin.read() if not files else "\n".join(
        open(f, encoding="utf-8").read() for f in files)
    text, normalized = normalize(text)
    if do_strip:
        out, counts = strip(text)
        total = sum(counts.values())
        for cat, n in counts.items():
            if n:
                print("stripped %d x %s" % (n, cat))
        if normalized:
            print("normalized: trailing whitespace stripped")
        print("VERDICT STRIPPED(%d)" % total)
        sys.stdout.write(out)
        return 0
    flags = scan(text)
    for (i, col, cat, span) in flags:
        print("%d:%d %s %r" % (i, col, cat, span))
    if normalized:
        print("normalized: trailing whitespace stripped")
    print("VERDICT", "FLAGGED(%d)" % len(flags) if flags else "CLEAN")
    return 1 if flags else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
