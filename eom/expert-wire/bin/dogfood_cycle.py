#!/usr/bin/env python3
"""dogfood_cycle - component F (SPEC-wire §12 minimal dogfood cycle, §11.5 step 4).

One real question -> keeper answer from corpus index -> one attest row appended (default
less-public, binding-unproven) -> chain-head pin computed over the public-projection range ->
seams.fyi view serves the feed + INDEPENDENT recompute of the pin passes -> supersession
re-ask appends a superseding row with the old row still signature-verifiable.

Dark-launch truth (§11.5 step 4): internal asks only; lands LOCAL under the Lab key; the
public path is untouched - nothing public fires today without Erah word plus the G checklist.

Gate: row sig-verifies, pin recomputes, view is provably derived.
"""
import argparse, hashlib, json, os, sqlite3, subprocess, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import attest_core as ac
import keeper_answer

HERE = os.path.dirname(os.path.abspath(__file__))
DOG = os.path.join(HERE, "..", "dogfood")


def run(cmd):
    r = subprocess.run(cmd, capture_output=True, text=True)
    return r.returncode, r.stdout.strip(), r.stderr.strip()


def independent_pin_recompute(db, pin_range):
    """Independent recompute of the pin: own SQL + own projection filter, no publisher import."""
    con = sqlite3.connect(db)
    rows = []
    for seq, content, chain_sha in con.execute(
            "SELECT seq, content, chain_sha FROM seams_ledger WHERE kind='attest' ORDER BY seq"):
        env = json.loads(content).get("a", {})
        vc = env.get("visibility_class")
        if pin_range == "public-projection" and vc in ("public", "less-public"):
            rows.append((seq, chain_sha))
    con.close()
    if not rows:
        return {"pin_range": pin_range, "range_head_n": 0, "range_head_chain": ac.PIN_EMPTY_HEAD}
    n, head = rows[-1]
    return {"pin_range": pin_range, "range_head_n": n, "range_head_chain": head}


def main():
    ap = argparse.ArgumentParser(description="first dogfood cycle (component F)")
    ap.add_argument("--question", required=True, help="one real question (the first real ask)")
    ap.add_argument("--ledger", default=os.path.join(DOG, "ledger.db"))
    ap.add_argument("--key", default=os.path.join(DOG, "keys", "lab.key"),
                    help="Lab key PEM (dark-launch: lands LOCAL under the Lab key)")
    ap.add_argument("--receipt", default=os.path.join(DOG, "..", "receipts",
                                                      "dogfood-cycle-2026-12-14.json"))
    args = ap.parse_args()

    os.makedirs(os.path.dirname(args.ledger), exist_ok=True)
    os.makedirs(os.path.dirname(args.receipt), exist_ok=True)
    receipt = {"cycle": "seams-expert-wire-v0/F-first-dogfood", "ts_start": ac.now_utc()}

    # 0. ledger bootstrap (append-only DDL, no schema change)
    rc, out, err = run([sys.executable, os.path.join(HERE, "ledger_bootstrap.py"), args.ledger])
    receipt["bootstrap"] = {"rc": rc, "out": out}

    # 1. keeper answer from the corpus index
    ans = keeper_answer.answer(args.question, "dogfood-local-2026-12-14")
    receipt["question"] = args.question
    receipt["answer_absent"] = ans.get("absent", False)
    receipt["citations"] = ans.get("citations", [])

    # 2. answer artifact -> cited-region home (content-addressed; local dogfood copy + BRIX home)
    sha = hashlib.sha256(ans["artifact_text"].encode()).hexdigest()
    local_art = os.path.join(DOG, "answers", sha + ".md")
    os.makedirs(os.path.dirname(local_art), exist_ok=True)
    open(local_art, "w").write(ans["artifact_text"])
    receipt["answer_artifact"] = {"home": "/srv/seams-content/content (BRIX, keeper custody)",
                                  "local_copy": local_art, "sha256": sha}

    # 3. attest row appended (default less-public, binding-unproven) under the Lab key
    rc, out, err = run([sys.executable, os.path.join(HERE, "seams_attest.py"),
                        "--db", args.ledger, "--key", args.key, "--namespace", "km-qa",
                        "--question", args.question, "--answer-home",
                        "/srv/seams-content/content", "--answer-sha", sha,
                        "--corpus-head-ref", "dogfood-local-2026-12-14",
                        "--seat", "neo",
                        "--gate-log", os.path.join(DOG, "gate-events.jsonl"),
                        "--owner-map", os.path.join(HERE, "..", "config", "owner-map.json"),
                        "--erah-pub", os.path.join(HERE, "..", "config", "erah.pub.b64")])
    row1 = json.loads(out) if out else {"ok": False, "err": err}
    receipt["attest_row_v1"] = row1
    if not row1.get("ok"):
        receipt["gate"] = "fail"; json.dump(receipt, open(args.receipt, "w"), indent=1); sys.exit(1)

    # 4. chain-head pin over the public-projection range (named config)
    pin_file = os.path.join(DOG, "pin.json")
    rc, out, err = run([sys.executable, os.path.join(HERE, "pin_publisher.py"),
                        "--db", args.ledger, "--out", pin_file])
    pub = json.loads(out) if out else {"ok": False, "err": err}
    receipt["pin_published"] = pub.get("pin")

    # 5. independent recompute of the pin passes
    recomp = independent_pin_recompute(args.ledger, "public-projection")
    receipt["pin_recompute"] = {"published": pub.get("pin"), "independent": recomp,
                                "pass": pub.get("pin", {}).get("range_head_n") == recomp["range_head_n"]
                                and pub.get("pin", {}).get("range_head_chain") == recomp["range_head_chain"]}

    # 6. seams.fyi view serves the feed + parity (provably derived)
    rc, out, err = run([sys.executable, os.path.join(HERE, "seams_fyi_relay.py"),
                        "--db", args.ledger, "--pin-file", pin_file,
                        "--parity-out", os.path.join(DOG, "parity-receipt.json")])
    parity = json.load(open(os.path.join(DOG, "parity-receipt.json")))
    receipt["view_parity"] = parity
    # feed content check: the row renders as attest-presence + pointer (less-public default)
    sys.path.insert(0, HERE)
    import seams_fyi_relay as relay
    feed, superseded = relay.derive_view(args.ledger)
    receipt["feed_rows"] = len(feed)
    receipt["feed_superseded_rows"] = superseded
    receipt["feed_binding_marker_visible"] = all(r.get("binding") == "binding-unproven" for r in feed)

    # 7. supersession re-ask: same question_hash appends a superseding row; old row stays verifiable
    rc, out, err = run([sys.executable, os.path.join(HERE, "seams_attest.py"),
                        "--db", args.ledger, "--key", args.key, "--namespace", "km-qa",
                        "--question", args.question, "--answer-home",
                        "/srv/seams-content/content", "--answer-sha", sha,
                        "--corpus-head-ref", "dogfood-local-2026-12-14",
                        "--seat", "neo",
                        "--gate-log", os.path.join(DOG, "gate-events.jsonl"),
                        "--owner-map", os.path.join(HERE, "..", "config", "owner-map.json"),
                        "--erah-pub", os.path.join(HERE, "..", "config", "erah.pub.b64")])
    row2 = json.loads(out) if out else {"ok": False, "err": err}
    receipt["attest_row_v2_superseding"] = row2
    con = sqlite3.connect(args.ledger)
    v1 = con.execute("SELECT content, sig, writer FROM seams_ledger WHERE key=? AND version=1",
                     (row1["key"],)).fetchone()
    con.close()
    old_verifiable = ac.verify_sig(v1[2], json.loads(v1[0]), v1[1])
    receipt["supersession"] = {"v2_ok": row2.get("ok"), "v2_supersedes": row2.get("supersedes"),
                               "old_row_still_signature_verifiable": old_verifiable,
                               "old_row_untouched": row1["canonical_sha"] != row2.get("canonical_sha")}

    # 8. parity RE-RUN after the final append: the receipt must reflect the final ledger
    # state, not a point-in-time snapshot taken before the supersession re-ask (housekeeping).
    rc, out, err = run([sys.executable, os.path.join(HERE, "seams_fyi_relay.py"),
                        "--db", args.ledger, "--pin-file", pin_file,
                        "--parity-out", os.path.join(DOG, "parity-receipt.json")])
    receipt["view_parity_final"] = json.load(open(os.path.join(DOG, "parity-receipt.json")))
    # PR #15 round-2 fix: the gate folds in the FINAL parity receipt, not just the
    # pre-supersession snapshot - a gate computed before step 8 could pass on stale parity.
    gate = (row1.get("ok") and row2.get("ok") and receipt["pin_recompute"]["pass"]
            and parity["parity"] == "pass" and old_verifiable and receipt["feed_binding_marker_visible"]
            and receipt["view_parity_final"]["parity"] == "pass")
    receipt["gate"] = "pass" if gate else "fail"
    receipt["ts_end"] = ac.now_utc()
    json.dump(receipt, open(args.receipt, "w"), indent=1)
    print(json.dumps({"gate": receipt["gate"], "receipt": args.receipt,
                      "row_v1": row1.get("version"), "row_v2": row2.get("version"),
                      "pin": receipt["pin_published"], "recompute_pass": receipt["pin_recompute"]["pass"]}))
    sys.exit(0 if gate else 1)


if __name__ == "__main__":
    main()
