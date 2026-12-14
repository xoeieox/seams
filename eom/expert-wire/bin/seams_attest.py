#!/usr/bin/env python3
"""seams_attest - the attest-row write path (component C, SPEC-wire §5/§12-C).

Copy-first extension of the landed T1-T10 write-path leg (seams-writepath/bin/seams_write.py):
same signing/canonical-bytes/exit-code discipline, seams-lend/0 lease verify at public half
(missing|expired -> DOWNGRADE writer_verified=0; holder mismatch|malformed -> REFUSE exit 2),
owner-map resolution (attest namespace -> keeper/owner), owner-plane Erah-key-only
HARD-REFUSAL (exit 3) at the curation crossing, gate-events JSONL, audit-floor trigger
(writer-floor DDL from ledger_bootstrap.py).

Attest law (SPEC-wire §4-§5):
  - attest rows take this wrapper/Seams-ledger write path DAY ONE; no D3 grandfather.
  - the row content is the signed attest envelope (attest_core.build_attest_envelope):
    pointers + attestations only, never raw bytes; binding always "binding-unproven".
  - supersession-per-question-hash: a re-ask APPENDS a superseding row (version+1 per
    question_hash key); appends never rewrite; every row stays signature-verifiable.
  - WITHHELD-as-row: answer_state="withheld" (corpus-consent ONLY, §8.4) carries no
    answer_pointer; absent (§3) and timeout (§6) are first-class states, also pointer-free.
    Pointer law: answer_pointer iff answered.
  - answer artifact home + content-addressed pointer (§4.2): pointer = {home, sha256}.

Ledger: the append-only seams_ledger table (ledger_bootstrap.py DDL, no schema change -
dark-launch additive). key = "attest:<question_hash>" so version is per-question monotonic
and supersession is the per-key version bump; kind = "attest".

Exit codes: 0 ok | 2 lease-refuse | 3 owner-plane refuse | 4 proof fail |
5 namespace unmapped | 6 db error | 7 attest envelope invalid.
"""
import argparse, json, os, sqlite3, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import attest_core as ac

REMOTE_SQL = "sqlite3 /data/memory/mem.db"


def fail(code, msg, extra=None):
    out = {"ok": False, "error": msg}
    if extra:
        out.update(extra)
    print(json.dumps(out))
    sys.exit(code)


def main():
    ap = argparse.ArgumentParser(description="attest-row write path (Seams Expert Wire v0)")
    ap.add_argument("--db", required=True, help="ledger db with seams_ledger (bootstrap DDL)")
    ap.add_argument("--key", required=True, help="ed25519 private key PEM (expert face)")
    ap.add_argument("--namespace", required=True, help="attest namespace (owner-map resolved)")
    ap.add_argument("--question", required=True, help="question as asked (stdin-eligible; hashed, never stored raw)")
    ap.add_argument("--answer-home", default=None, help="answer artifact home (cited region, §4.2)")
    ap.add_argument("--answer-sha", default=None, help="answer artifact content hash (64 hex)")
    ap.add_argument("--corpus-head-ref", required=True, help="pin of corpus/archive state at synthesis time")
    ap.add_argument("--visibility", default=ac.DEFAULT_VISIBILITY,
                    help="public|less-public|projection-excluded (default less-public, fail-closed)")
    ap.add_argument("--consent-class", default=None)
    ap.add_argument("--answer-state", default="answered",
                    choices=("answered", "withheld", "absent", "timeout"),
                    help="answered | withheld (corpus-consent ONLY, §8.4) | absent "
                         "(corpus-absent, first-class, §3) | timeout (~5s synth, §6)")
    ap.add_argument("--withheld", action="store_true",
                    help="alias for --answer-state withheld (consent-withheld only)")
    ap.add_argument("--seat", default=None,
                    help="invoking seat recorded in gate-events (housekeeping: never hardcoded)")
    ap.add_argument("--cited-classes", default=None,
                    help="comma-separated visibility classes of the cited corpus rows "
                         "(withheld,secret,unclassified) - disclosure field for future "
                         "default-deny audit (adjudication 2026-12-14)")
    ap.add_argument("--lease", default=None, help="seams-lend/0 lease JSON")
    ap.add_argument("--owner-map", required=True, help="JSON namespace->owner")
    ap.add_argument("--erah-pub", required=True, help="pinned Erah ed25519 public key, base64 raw32")
    ap.add_argument("--gate-log", default=None, help="gate events JSONL")
    ap.add_argument("--remote", default=None, help="optional user@host mirror (P2 template)")
    args = ap.parse_args()

    ts = ac.now_utc()
    proofs = {}
    proofs["P5_true_utc"] = bool(ac.UTC_RE.match(ts))

    qh = ac.question_hash(args.question)
    priv = ac.load_priv(args.key)
    pub_b64 = ac.pub_b64_of(priv)
    writer_id = ac.writer_id_of(priv)

    omap = json.load(open(args.owner_map))
    owner = omap.get(args.namespace)
    if owner is None:
        fail(5, f"namespace {args.namespace!r} not in owner map", {"namespace": args.namespace})
    if owner == "erah":
        erah_pub = open(args.erah_pub).read().strip()
        if pub_b64 != erah_pub:
            fail(3, "owner-plane write with non-Erah key", {"namespace": args.namespace, "writer": writer_id})

    # seams-lend/0 lease verify at public half; stated consequence (leg semantics):
    lease_state, writer_verified = "downgraded", 0
    if args.lease and os.path.exists(args.lease):
        try:
            lease = json.load(open(args.lease))
        except Exception:
            lease = None
        if lease is None:
            fail(2, "malformed lease", {"lease": args.lease})
        if lease.get("lease") != "seams-lend/0":
            fail(2, "lease not seams-lend/0", lease)
        if lease.get("holder") != writer_id:
            fail(2, "lease holder mismatch", {"lease_holder": lease.get("holder"), "writer": writer_id})
        exp = lease.get("expires_utc", "")
        if not exp or exp < ts:
            lease_state = "downgraded"
        else:
            lease_state, writer_verified = "verified", 1

    # envelope + validator (fail-closed: invalid envelope never deposits)
    state = "withheld" if args.withheld else args.answer_state
    ap_ptr = None
    if state == "answered":
        if not args.answer_home or not args.answer_sha:
            fail(7, "answered row needs --answer-home and --answer-sha (pointers, never bytes)")
        ap_ptr = ac.answer_pointer(args.answer_home, args.answer_sha)
    env = ac.build_attest_envelope(qh, ap_ptr, args.corpus_head_ref,
                                   visibility_class=args.visibility,
                                   consent_class=args.consent_class,
                                   answer_state=state,
                                   cited_visibility_classes=(
                                       [c.strip() for c in args.cited_classes.split(",") if c.strip()]
                                       if args.cited_classes else None))
    errs = ac.validate_attest_envelope(env)
    if errs:
        fail(7, "attest envelope invalid", {"errors": errs})

    # supersession: per question_hash, find the current head row to supersede
    key = f"attest:{qh}"
    con = sqlite3.connect(args.db)
    try:
        head = con.execute(
            "SELECT version, chain_sha FROM seams_ledger WHERE key=? ORDER BY version DESC LIMIT 1",
            (key,)).fetchone()
        supersedes = None
        if head:
            supersedes = head  # (version, chain_sha) of the row being superseded
        ver = (head[0] + 1) if head else 1
        env_out = dict(env)
        if supersedes:
            env_out["supersedes"] = {"version": supersedes[0], "chain_sha": supersedes[1]}
        errs2 = ac.validate_attest_envelope(env_out)
        if errs2:
            fail(7, "attest envelope invalid (with supersession)", {"errors": errs2})
        body = {"a": env_out, "ki": ac.KIND, "n": args.namespace, "t": ts, "w": pub_b64}
        sig_b64 = ac.sign_body(priv, body)
        canonical_sha = __import__("hashlib").sha256(ac.canonical_bytes(body)).hexdigest()
        prev = con.execute("SELECT chain_sha FROM seams_ledger WHERE writer=? ORDER BY seq DESC LIMIT 1",
                           (pub_b64,)).fetchone()
        prev_sha = prev[0] if prev else None
        content = json.dumps(body, sort_keys=True, separators=(",", ":"))
        con.execute(
            "INSERT INTO seams_ledger(key,version,content,tags,kind,appended_at,writer,sig,writer_verified,prev_sha,chain_sha) "
            "VALUES(?,?,?,?,?,?,?,?,?,?,?)",
            (key, ver, content, f"question_hash={qh}", ac.KIND, ts, pub_b64, sig_b64,
             writer_verified, prev_sha, canonical_sha))
        con.commit()
        # read-back proof (exact-key): the appended row verifies against its own sig
        row = con.execute("SELECT content, sig, writer FROM seams_ledger WHERE key=? AND version=?",
                          (key, ver)).fetchone()
        con.close()
    except sqlite3.Error as e:
        fail(6, f"db error: {e}")
    proofs["P4_exact_key_readback"] = bool(row) and ac.verify_sig(pub_b64, json.loads(row[0]), row[1])
    if not all(proofs.values()):
        fail(4, "proof failure", proofs)

    if args.gate_log:
        with open(args.gate_log, "a") as f:
            f.write(json.dumps({"ts": ts, "seat": args.seat or "unattributed",
                                "action": "attest-write", "namespace": args.namespace,
                                "owner": owner, "question_hash": qh, "writer": writer_id, "version": ver,
                                "visibility": args.visibility, "answer_state": env["answer_state"],
                                "lease": lease_state, "writer_verified": writer_verified,
                                "result": "ok", "canonical_sha": canonical_sha}) + "\n")

    print(json.dumps({"ok": True, "key": key, "version": ver, "question_hash": qh,
                      "namespace": args.namespace, "owner": owner, "writer": writer_id,
                      "lease": lease_state, "writer_verified": writer_verified, "ts": ts,
                      "sig": sig_b64, "canonical_sha": canonical_sha,
                      "supersedes": env_out.get("supersedes"), "proofs": proofs}))


if __name__ == "__main__":
    main()
