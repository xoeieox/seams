#!/usr/bin/env python3
"""key_deposit - depositor-key write path for the Seams ledger (epic 04c, leg v3n).

Deposit law (F4/F5/F7):
  - A deposit is an APPENDED row in seams_ledger: key = "key:ed25519:<pub-b64>",
    kind = "key_deposit", version monotonic per key (supersession discipline of
    the attest path). Content = the signed deposit envelope {pub, deposited_at,
    lease_until?, agent?, note?, seeded_by?}.
  - The envelope is signed by the depositor's OWN key (proof of possession):
    sig over canonical_bytes(envelope), writer = depositor writer-id,
    writer_verified = 1 (the writer-floor trigger is satisfied by construction).
  - R1 (PR #16 review): the sig column signs EXACTLY the stored content bytes -
    the envelope is built ONCE, signed, and stored as-is; the append helpers
    never re-build it. Two sanctioned routes keep every row verifiable against
    its stored content: (a) writer-built envelope signed by the depositor key
    (CLI + seed paths), (b) the depositor's SIGNED BODY stored as content
    (/api/deposit: content = the body the client signed, sig column = its sig;
    canonical_bytes excludes sig, so verify_sig(pub, content, sig) holds).
  - Revocation is a TOMBSTONE: an appended kind = "key_revocation" row at
    version+1. The ledger's no-UPDATE/no-DELETE triggers make append the only
    mechanism - a rotated-out or revoked key is not admitted because its latest
    row is the tombstone, never because a row was edited away (F5).
  - Lease-to-agent: a deposit may carry lease_until + agent; the gate refuses an
    expired lease (402 detail lease_expired), so a leased key is not admitted
    forever (F5 rotation/expiry semantics).
  - Agent-may-deposit-its-own (F7): /api/deposit on the face accepts any
    well-formed self-signed deposit - an agent may deposit its own key with no
    pre-approval; deposit is voluntary, membership doubles as consent.

CLI:
  key_deposit.py --db DB --pub PUB_B64 --priv KEY [--lease-until ISO] [--agent A]
                 [--note N] [--seeded-by SEAT]
  key_deposit.py --db DB --pub PUB_B64 --priv KEY --revoke --reason R
Exit: 0 ok | 4 proof fail (bad priv/pub form) | 6 db error.
"""
import argparse, json, os, sqlite3, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import attest_core as ac
import ledger_gate as lg


def deposit_envelope(pub_b64, lease_until=None, agent=None, note=None, seeded_by=None):
    env = {"pub": pub_b64, "deposited_at": ac.now_utc(), "lease_until": lease_until,
           "agent": agent, "note": note}
    if seeded_by:
        env["seeded_by"] = seeded_by
    return env


def revocation_envelope(pub_b64, reason):
    """The tombstone body. Built ONCE, signed, stored as-is (R1: no placeholder
    revoked_at - the sig must verify against the stored content)."""
    return {"pub": pub_b64, "revoked_at": ac.now_utc(), "reason": reason,
            "revoked": True}


def _next_version(con, key_id):
    row = con.execute("SELECT MAX(version) FROM seams_ledger WHERE key = ?",
                      (key_id,)).fetchone()
    return (row[0] or 0) + 1


def writer_id_of_pub(pub_b64):
    """Writer id from a raw32 ed25519 public key (same derivation as ac.writer_id_of)."""
    import base64, hashlib
    return hashlib.sha256(base64.b64decode(pub_b64)).hexdigest()[:16]


def append_deposit(db, pub_b64, env, sig_b64, writer_verified=1):
    """Append a key_deposit row. R1: env is the EXACT stored content and sig_b64
    signs canonical_bytes(env) with the depositor key - the row is
    signature-verifiable against its stored content by construction. The caller
    builds env once (deposit_envelope, or the signed /api/deposit body); this
    helper never re-builds it (the old double-build made deposited_at diverge
    from the signed bytes)."""
    if not lg.KEY_RE.fullmatch(lg.key_id_of(pub_b64)):
        raise ValueError("pub not a raw32 ed25519 b64")
    key_id = lg.key_id_of(pub_b64)
    con = sqlite3.connect(db, timeout=lg.LEDGER_LOOKUP_TIMEOUT)
    try:
        version = _next_version(con, key_id)
        con.execute(
            "INSERT INTO seams_ledger (key, version, content, tags, kind, appended_at,"
            " writer, sig, writer_verified) VALUES (?,?,?,?,?,?,?,?,?)",
            (key_id, version, json.dumps(env), "key-deposit", lg.DEPOSIT_KIND,
             env.get("deposited_at") or ac.now_utc(), writer_id_of_pub(pub_b64),
             sig_b64, writer_verified))
        con.commit()
    finally:
        con.close()
    return {"ok": True, "key": key_id, "version": version, "kind": lg.DEPOSIT_KIND}


def append_revocation(db, pub_b64, env, sig_b64):
    """Append a key_revocation tombstone at version+1 (F5: no UPDATE/DELETE
    exists). R1: env is the EXACT stored content (revocation_envelope) and
    sig_b64 signs it - no placeholder revoked_at."""
    key_id = lg.key_id_of(pub_b64)
    con = sqlite3.connect(db, timeout=lg.LEDGER_LOOKUP_TIMEOUT)
    try:
        version = _next_version(con, key_id)
        con.execute(
            "INSERT INTO seams_ledger (key, version, content, tags, kind, appended_at,"
            " writer, sig, writer_verified) VALUES (?,?,?,?,?,?,?,?,?)",
            (key_id, version, json.dumps(env), "key-revocation", lg.REVOCATION_KIND,
             env["revoked_at"], None, sig_b64, 1))
        con.commit()
    finally:
        con.close()
    return {"ok": True, "key": key_id, "version": version, "kind": lg.REVOCATION_KIND}


def main():
    ap = argparse.ArgumentParser(description="depositor-key deposit/revocation write path")
    ap.add_argument("--db", required=True)
    ap.add_argument("--pub", required=True, help="depositor ed25519 public key, base64 raw32")
    ap.add_argument("--priv", default=None, help="depositor private key (signs the envelope)")
    ap.add_argument("--lease-until", default=None, help="ISO-8601 UTC lease deadline")
    ap.add_argument("--agent", default=None, help="leased agent id (lease-to-agent)")
    ap.add_argument("--note", default=None)
    ap.add_argument("--seeded-by", default=None, help="estate seed act (day-one seed set)")
    ap.add_argument("--revoke", action="store_true")
    ap.add_argument("--reason", default=None)
    args = ap.parse_args()
    try:
        # R1: build the envelope ONCE, sign that exact object, store that exact
        # object. (The old code signed a second envelope build - deposited_at
        # diverged - and the revoke path signed a revoked_at="sig" placeholder.)
        env = (revocation_envelope(args.pub, args.reason) if args.revoke else
               deposit_envelope(args.pub, args.lease_until, args.agent, args.note,
                                args.seeded_by))
        sig = None
        if args.priv:
            priv = ac.load_priv(args.priv)
            if ac.pub_b64_of(priv) != args.pub:
                print(json.dumps({"ok": False, "error": "priv/pub mismatch"}))
                sys.exit(4)
            sig = ac.sign_body(priv, env)
        if args.revoke:
            out = append_revocation(args.db, args.pub, env, sig)
        else:
            out = append_deposit(args.db, args.pub, env, sig)
        print(json.dumps(out))
    except sqlite3.Error as e:
        print(json.dumps({"ok": False, "error": f"db error: {e}"}))
        sys.exit(6)
    except ValueError as e:
        print(json.dumps({"ok": False, "error": str(e)}))
        sys.exit(4)


if __name__ == "__main__":
    main()
