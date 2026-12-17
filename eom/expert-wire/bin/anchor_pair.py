#!/usr/bin/env python3
"""
anchor_pair - dual-anchor identity write path + linkage reader (seams-dual-anchor-v0, leg k2r).

COLD root --(anchor_mint)--> HOT anchor --(key_pairing)--> leaf keys. The leaf is the public
acting identity; the anchor link is PRIVATE connective tissue (D2), sealed at rest (R2-7).
9 row kinds: key_pairing, anchor_mint, quorum_vouch, leaf_migration, leaf_unpair,
anchor_collapse, act_invalidation, pair_dispute + reused key_revocation. Write-time
invariants: one active pairing/leaf (tx-wrapped read-then-write), cold seeded before hot,
mint sig vs pinned cold key, tombstoned signers rejected (incl. a tombstoned COLD at mint),
M=8 leaves/anchor, collapse throttled (3/anchor/window) + priced (1 trust unit DEBITED at
write time from the identity's recorded trust cost, verified against prior penalties),
dead-cold blocks new-hot mints with a renewal exception. Gate third state: linked | link-exists-undisclosed | no-link; degraded
DERIVED at read time. Box: X25519(leaf priv, anchor pub) + Salsa20 stream + Poly1305,
24-byte nonce prefix. Secrets by path only (--priv PATH).

Erah rulings 2026-12-16 (built, not flagged):
  1 dormancy   - read-time derived flag, fifth link-health value 'dormant' (~30d named
                 constant DORMANCY_WINDOW in ledger_gate), a trust signal NOT a deadline;
                 last-act fallback (paired_at) for never-acted leaves.
  2 thief acts - holder-declared act_invalidation scoped to the compromise window +
                 future-act tombstone of the stolen leaf (write-time required) + the
                 declaration is a public row carrying a reason field.
  3 cold succession - write-as-check-in on schedule (checkin subcommand = renewal mint);
                 compound cold+hot loss TERMINAL (derived in the gate fold); awareness =
                 gate-side time-to-dead (cold_ttd) in-envelope; the watcher is ops-owned,
                 out-of-envelope.
  4 lattice    - cold revokes hot, hot revokes leaves, leaf revokes itself unconditionally
                 (key_deposit --revoke); ancestor revocation DEGRADES-not-kills with a
                 re-anchor path; signer-eligibility matrix per edge (SIGNER_MATRIX);
                 one death path per entity: the key_revocation tombstone is the only death.
"""
import argparse, base64, json, os, secrets, sqlite3, sys, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import attest_core as ac
import ledger_gate as lg
import key_deposit as kd
from cryptography.hazmat.primitives import poly1305, serialization
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey

COLD_GRACE_WINDOW = lg.COLD_GRACE_WINDOW   # addition A: dead iff now >= stamp + window
COLLAPSE_WINDOW = 86400
COLLAPSE_MAX = 3                   # per ANCHOR per window (addition B)
COLLAPSE_COST = 1                  # trust-unit floor, debited at write time
TRUST_BASE = 5                     # recorded trust cost per identity (C2 trust ledger)
M = 8                              # leaves-per-anchor cap
K_MIN, K_MAX = 3, 5                # quorum size
SEAL_ENC = "x25519-xsalsa20-poly1305"
COLD_PIN = "/home/<internal-user>/seams-expert/cold-root-pin.json"   # ops seat k1p installs
# Ruling 4 (lattice): signer-eligibility matrix per edge. One row per kind; the write
# path enforces it. One death path per entity: key_revocation is the only tombstone.
SIGNER_MATRIX = {
    "key_pairing": "anchor",          # D1: anchor signs over the leaf deposit
    "anchor_mint": "cold",            # cold mints hot; doubles as renewal stamp
    "leaf_unpair": "leaf",            # leaf retires its own pairing
    "leaf_migration": "new-anchor|quorum",   # promoted leaf, or quorum vouches
    "quorum_vouch": "vouching-leaf",
    "anchor_collapse": "collapsing-leaf",
    "act_invalidation": "leaf-holder|re-anchored-anchor|quorum",  # ruling 2
    "pair_dispute": "paired-leaf|anchor",
}

def _rot(v, c):
    return ((v << c) | (v >> (32 - c))) & 0xffffffff

def _salsa(key, nonce, ctr):
    k = [int.from_bytes(key[i * 4:i * 4 + 4], "little") for i in range(8)]
    n = [int.from_bytes(nonce[i * 4:i * 4 + 4], "little") for i in range(2)]
    st = [0x61707865, k[0], k[1], k[2], k[3], 0x3320646e, n[0], n[1],
          0x79622d32, k[4], k[5], k[6], k[7], 0x6b652064, ctr & 0xffffffff, ctr >> 32]
    x = st[:]
    for _ in range(10):
        x[0] += x[12]; x[4] ^= _rot(x[0] + x[15], 7); x[8] ^= _rot(x[4] + x[1], 9); x[12] ^= _rot(x[8] + x[6], 13); x[0] ^= _rot(x[12] + x[1], 18)
        x[1] += x[13]; x[5] ^= _rot(x[1] + x[0], 7); x[9] ^= _rot(x[5] + x[4], 9); x[13] ^= _rot(x[9] + x[8], 13); x[1] ^= _rot(x[13] + x[4], 18)
        x[2] += x[14]; x[6] ^= _rot(x[2] + x[1], 7); x[10] ^= _rot(x[6] + x[5], 9); x[14] ^= _rot(x[10] + x[9], 13); x[2] ^= _rot(x[14] + x[9], 18)
        x[3] += x[15]; x[7] ^= _rot(x[3] + x[2], 7); x[11] ^= _rot(x[7] + x[6], 9); x[15] ^= _rot(x[11] + x[10], 13); x[3] ^= _rot(x[15] + x[10], 18)
        x[0] += x[4]; x[5] ^= _rot(x[0] + x[5], 7); x[10] ^= _rot(x[5] + x[10], 9); x[15] ^= _rot(x[10] + x[15], 13); x[5] ^= _rot(x[15] + x[0], 18)
        x[1] += x[6]; x[7] ^= _rot(x[1] + x[6], 7); x[8] ^= _rot(x[6] + x[7], 9); x[9] ^= _rot(x[7] + x[8], 13); x[6] ^= _rot(x[9] + x[1], 18)
        x[2] += x[11]; x[13] ^= _rot(x[2] + x[11], 7); x[4] ^= _rot(x[13] + x[4], 9); x[14] ^= _rot(x[4] + x[14], 13); x[11] ^= _rot(x[14] + x[2], 18)
        x[3] += x[8]; x[12] ^= _rot(x[3] + x[8], 7); x[9] ^= _rot(x[12] + x[9], 9); x[6] ^= _rot(x[6] + x[3], 13); x[8] ^= _rot(x[9] + x[6], 18)
    return b"".join(((x[i] + st[i]) & 0xffffffff).to_bytes(4, "little") for i in range(16))

def _x_pub(anchor_pub):
    raw = bytearray(base64.b64decode(anchor_pub)); raw[31] &= 0x7f   # ed25519 -> curve25519
    return bytes(raw)

def _seed(priv):
    return priv.private_bytes(serialization.Encoding.Raw, serialization.PrivateFormat.Raw,
                              serialization.NoEncryption())

def _shared(leaf_priv, anchor_pub):
    return X25519PrivateKey.from_private_bytes(_seed(leaf_priv)).exchange(
        X25519PublicKey.from_public_bytes(_x_pub(anchor_pub)))

def _ks(shared, nonce, nbytes):
    return b"".join(_salsa(shared, nonce[:16], c) for c in range((nbytes + 63) // 64 + 1))

def seal(leaf_priv, anchor_pub, payload):
    shared, nonce = _shared(leaf_priv, anchor_pub), secrets.token_bytes(24)
    pb = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
    ks = _ks(shared, nonce, len(pb) + 32)
    ct = bytes(a ^ b for a, b in zip(ks[32:], pb))
    tag = poly1305.Poly1305(ks[:32]); tag.update(nonce[16:] + ct)
    return base64.b64encode(nonce + ct + tag.finalize()).decode()

def unseal(leaf_priv, anchor_pub, blob):
    shared = _shared(leaf_priv, anchor_pub)
    blob = base64.b64decode(blob); nonce, body = blob[:24], blob[24:]
    ct, tag = body[:-16], body[-16:]
    ks = _ks(shared, nonce, len(ct) + 32)
    p = poly1305.Poly1305(ks[:32]); p.update(nonce[16:] + ct)
    if p.finalize() != tag:
        raise ValueError("seal tamper")
    return json.loads(bytes(a ^ b for a, b in zip(ks[32:], ct)).decode())

def _con(db):
    con = sqlite3.connect(db, timeout=lg.LEDGER_LOOKUP_TIMEOUT); con.isolation_level = None
    return con

def _tx(con, fn):
    con.execute("BEGIN IMMEDIATE")           # one-active-pairing atomicity: read-then-write
    try:
        r = fn(con); con.execute("COMMIT"); return r
    except BaseException:                    # _die raises SystemExit (not Exception)
        con.execute("ROLLBACK"); raise
    finally:
        con.close()

def _put(con, key_id, kind, content, sig, writer):
    v = (con.execute("SELECT MAX(version) FROM seams_ledger WHERE key=?", (key_id,)).fetchone()[0] or 0) + 1
    con.execute("INSERT INTO seams_ledger (key,version,content,tags,kind,appended_at,writer,sig,writer_verified)"
                " VALUES (?,?,?,?,?,?,?,?,1)",
                (key_id, v, json.dumps(content), "anchor-pair", kind, ac.now_utc(), writer, sig))
    return v

def _latest(con, key_id, kinds):
    return con.execute("SELECT kind,content,writer,appended_at FROM seams_ledger WHERE key=? AND kind IN (%s)"
                       " ORDER BY version DESC LIMIT 1" % ",".join("?" * len(kinds)),
                       (key_id,) + kinds).fetchone()

def _tombstoned(con, key_id):
    r = con.execute("SELECT kind FROM seams_ledger WHERE key=? ORDER BY version DESC LIMIT 1", (key_id,)).fetchone()
    return bool(r and r[0] == "key_revocation")

def _trust_debits(con, key_id):
    """C2: prior trust debits for ONE identity - collapse penalties + quorum costs.
    The same ledger for both (spec: 'the same ledger as quorum cost')."""
    a = con.execute("SELECT COALESCE(SUM(CAST(json_extract(content,'$.penalty') AS INTEGER)),0)"
                    " FROM seams_ledger WHERE key=? AND kind='anchor_collapse'", (key_id,)).fetchone()[0]
    b = con.execute("SELECT COALESCE(SUM(CAST(json_extract(content,'$.trust_cost') AS INTEGER)),0)"
                    " FROM seams_ledger WHERE key=? AND kind='quorum_vouch'", (key_id,)).fetchone()[0]
    return a + b

def _debit(con, key_id, cost):
    """C2: write-time trust debit, verified against prior penalties for that identity.
    Returns the balance AFTER the debit; trust_exhausted when the recorded trust cost
    no longer covers it. The self-declared penalty field alone is not the price."""
    bal = TRUST_BASE - _trust_debits(con, key_id)
    if bal < cost:
        raise _die("trust_exhausted")
    return bal - cost

def _signer_ok(kind, role):
    """L1: SIGNER_MATRIX is the enforcement surface - a write path's signer role must
    be one of the matrix's eligible roles for that kind (no per-path edge rules)."""
    return role in SIGNER_MATRIX[kind].split("|")

def _active(con, leaf):
    r = _latest(con, leaf, ("key_pairing", "leaf_unpair", "leaf_migration"))
    return r if r and r[0] in ("key_pairing", "leaf_migration") else None

def _leaves(con, anchor):
    n = 0
    for key, content in con.execute("SELECT key,content FROM seams_ledger WHERE kind='key_pairing'"):
        if json.loads(content).get("anchor") == anchor and _active(con, key):
            n += 1
    return n

def _die(msg):
    print(json.dumps({"ok": False, "error": msg})); return SystemExit(4)

def _cold_stamp(con, writer):
    r = con.execute("SELECT content FROM seams_ledger WHERE kind='anchor_mint' AND writer=? "
                    "ORDER BY version DESC LIMIT 1", (writer,)).fetchone()
    return json.loads(r[0]).get("minted_at") if r else None

def _pub_of(key_id):
    return key_id.split(":", 2)[2]

# ---- subcommands ----
def cmd_pair(a):
    def run(con):
        apriv = ac.load_priv(a.anchor_priv); apub = ac.pub_b64_of(apriv)
        lpriv = ac.load_priv(a.leaf_priv); lpub = ac.pub_b64_of(lpriv)
        leaf, anchor = lg.key_id_of(lpub), lg.key_id_of(apub)
        if _tombstoned(con, anchor): raise _die("tombstoned_signer")
        if not _signer_ok("key_pairing", "anchor"): raise _die("signer_ineligible")
        if _active(con, leaf): raise _die("active_pairing_exists")
        if _leaves(con, anchor) >= M: raise _die("m_cap")
        paired_at = ac.now_utc()   # one stamp: sealed payload and row agree
        content = {"sealed": seal(lpriv, apub, {"leaf": leaf, "anchor": anchor,
                                                  "paired_at": paired_at}),
                   "enc": SEAL_ENC, "anchor": anchor, "leaf": leaf, "paired_at": paired_at}
        if a.tier: content["assurance_tier"] = a.tier
        v = _put(con, leaf, "key_pairing", content, ac.sign_body(apriv, content), kd.writer_id_of_pub(apub))
        return {"ok": True, "kind": "key_pairing", "key": leaf, "version": v}
    print(json.dumps(_tx(_con(a.db), run)))

def cmd_mint(a):
    def run(con):
        cpriv = ac.load_priv(a.cold_priv); cpub = ac.pub_b64_of(cpriv); cold = lg.key_id_of(cpub)
        if not con.execute("SELECT 1 FROM seams_ledger WHERE key=? AND kind='key_deposit'", (cold,)).fetchone():
            raise _die("cold_not_seeded")
        # C1: a tombstoned cold root may not mint (same _tombstoned check as pair/promote).
        if _tombstoned(con, cold): raise _die("tombstoned_signer")
        if not _signer_ok("anchor_mint", "cold"): raise _die("signer_ineligible")
        content = {"hot_pub": a.hot_pub, "minted_at": ac.now_utc(), "root_ref": a.root_ref}
        if a.renewal: content["renewal"] = True
        sig = ac.sign_body(cpriv, content)
        pin = json.load(open(a.pin)).get("cold_pub")
        if not pin or not ac.verify_sig(pin, content, sig): raise _die("pin_mismatch")
        stamp = _cold_stamp(con, kd.writer_id_of_pub(cpub))
        if not a.renewal and stamp and time.time() >= lg._lease_epoch(stamp) + COLD_GRACE_WINDOW:
            raise _die("cold_dead")
        v = _put(con, lg.key_id_of(a.hot_pub), "anchor_mint", content, sig, kd.writer_id_of_pub(cpub))
        return {"ok": True, "kind": "anchor_mint", "key": lg.key_id_of(a.hot_pub), "version": v}
    print(json.dumps(_tx(_con(a.db), run)))

def cmd_revoke_anchor(a):
    env = kd.revocation_envelope(a.pub, a.reason)
    print(json.dumps(kd.append_revocation(a.db, a.pub, env, ac.sign_body(ac.load_priv(a.priv), env))))

def cmd_unpair(a):
    def run(con):
        lpriv = ac.load_priv(a.leaf_priv); lpub = ac.pub_b64_of(lpriv); leaf = lg.key_id_of(lpub)
        if not _active(con, leaf): raise _die("no_active_pairing")
        if not _signer_ok("leaf_unpair", "leaf"): raise _die("signer_ineligible")
        body = {"leaf": leaf, "unpaired_at": ac.now_utc(), "reason": a.reason}
        v = _put(con, leaf, "leaf_unpair", body, ac.sign_body(lpriv, body), kd.writer_id_of_pub(lpub))
        return {"ok": True, "kind": "leaf_unpair", "key": leaf, "version": v}
    print(json.dumps(_tx(_con(a.db), run)))

def cmd_quorum(a):
    def run(con):
        vpriv = ac.load_priv(a.vouch_priv); vpub = ac.pub_b64_of(vpriv); vleaf = lg.key_id_of(vpub)
        act = _active(con, vleaf)
        if not act: raise _die("no_active_pairing")
        if act[0] == "key_pairing" and _tombstoned(con, json.loads(act[1]).get("anchor")):
            raise _die("quorum_ineligible")   # latest ACTIVE pairing signed by a tombstoned anchor
        if not _signer_ok("quorum_vouch", "vouching-leaf"): raise _die("signer_ineligible")
        bal = _debit(con, vleaf, COLLAPSE_COST)   # C2: quorum cost DEBITED, not just recorded
        content = {"target": a.target, "vouch_leaf": vleaf, "anchor": json.loads(act[1]).get("anchor"),
                   "trust_cost": COLLAPSE_COST, "trust_balance_after": bal}
        v = _put(con, vleaf, "quorum_vouch", content, ac.sign_body(vpriv, content), kd.writer_id_of_pub(vpub))
        return {"ok": True, "kind": "quorum_vouch", "key": vleaf, "version": v, "trust_balance_after": bal}
    print(json.dumps(_tx(_con(a.db), run)))

def cmd_promote(a):
    def run(con):
        ppriv = ac.load_priv(a.leaf_priv); ppub = ac.pub_b64_of(ppriv); pleaf = lg.key_id_of(ppub)
        if not _signer_ok("leaf_migration", "new-anchor" if a.anchor_priv else "quorum"):
            raise _die("signer_ineligible")
        old = None
        if a.anchor_priv:
            old = lg.key_id_of(ac.pub_b64_of(ac.load_priv(a.anchor_priv)))
            if _tombstoned(con, old): raise _die("tombstoned_signer")
        else:
            # quorum path: the dead anchor is the target leaf's OWN active pairing's
            # anchor (fan-out stays bounded to that anchor's leaves, N <= M).
            act = _active(con, pleaf)
            old = json.loads(act[1]).get("anchor") if act else None
            anchors = {json.loads(c).get("anchor") for (c,) in con.execute(
                "SELECT content FROM seams_ledger WHERE kind='quorum_vouch' AND json_extract(content,'$.target')=?", (pleaf,))}
            if len(anchors) < K_MIN: raise _die("quorum_short")
            if len(anchors) > K_MAX: raise _die("quorum_over")   # L4: K_MAX caps the quorum path
        if _active(con, pleaf):
            _put(con, pleaf, "leaf_unpair", {"leaf": pleaf, "unpaired_at": ac.now_utc(), "reason": "promoted"},
                 ac.sign_body(ppriv, {"leaf": pleaf}), kd.writer_id_of_pub(ppub))
        reseals = {}
        for vp in (a.vouch_priv or []):
            vpub = ac.pub_b64_of(ac.load_priv(vp))
            reseals[lg.key_id_of(vpub)] = seal(ac.load_priv(vp), ppub, {"promoted": pleaf, "to_anchor": ppub})
        n = 0
        for key, content in con.execute("SELECT key,content FROM seams_ledger WHERE kind='key_pairing'"):
            if old and json.loads(content).get("anchor") != old: continue
            body = {"leaf": key, "to_anchor": ppub, "migrated_at": ac.now_utc()}
            if reseals: body["reseals"] = reseals
            _put(con, key, "leaf_migration", body, ac.sign_body(ppriv, body), kd.writer_id_of_pub(ppub)); n += 1
        return {"ok": True, "kind": "leaf_migration", "promoted": pleaf, "migrated": n}
    print(json.dumps(_tx(_con(a.db), run)))

def cmd_collapse(a):
    def run(con):
        lpriv = ac.load_priv(a.leaf_priv); lpub = ac.pub_b64_of(lpriv); leaf = lg.key_id_of(lpub)
        act = _active(con, leaf)
        if not act: raise _die("no_active_pairing")
        anchor = json.loads(act[1]).get("anchor")
        n = con.execute("SELECT COUNT(*) FROM seams_ledger WHERE kind='anchor_collapse' "
                        "AND json_extract(content,'$.anchor')=? AND appended_at >= datetime('now',?)",
                        (anchor, "-86400 seconds")).fetchone()[0]
        if n >= COLLAPSE_MAX: raise _die("collapse_throttled")   # per ANCHOR, not per leaf
        if not _signer_ok("anchor_collapse", "collapsing-leaf"): raise _die("signer_ineligible")
        bal = _debit(con, leaf, COLLAPSE_COST)   # C2: write-time debit, verified vs prior penalties
        content = {"leaf": leaf, "anchor": anchor, "penalty": COLLAPSE_COST,
                   "trust_balance_after": bal, "collapsed_at": ac.now_utc()}
        v = _put(con, leaf, "anchor_collapse", content, ac.sign_body(lpriv, content), kd.writer_id_of_pub(lpub))
        return {"ok": True, "kind": "anchor_collapse", "key": leaf, "version": v,
                "penalty": COLLAPSE_COST, "trust_balance_after": bal}
    print(json.dumps(_tx(_con(a.db), run)))

def cmd_invalidate(a):
    """Ruling 2 (thief acts): holder-declared act_invalidation scoped to the
    compromise window. The stolen leaf's future-act tombstone (its own
    key_revocation) is write-time REQUIRED; the declaration is a public row
    carrying a reason field."""
    def run(con):
        leaf = lg.key_id_of(a.leaf)
        if not _tombstoned(con, leaf):
            raise _die("no_future_act_tombstone")   # stolen leaf must be tombstoned first
        if not _signer_ok("act_invalidation", "leaf-holder"): raise _die("signer_ineligible")
        rev = con.execute("SELECT appended_at FROM seams_ledger WHERE key=? AND kind='key_revocation' "
                          "ORDER BY version DESC LIMIT 1", (lg.key_id_of(a.pub),)).fetchone()
        if not rev: raise _die("no_revocation")
        q = ("SELECT content FROM seams_ledger WHERE key=? AND kind='attest' AND appended_at < ?"
             + (" AND appended_at >= ?" if a.window_start else ""))
        args = [leaf, rev[0]] + ([a.window_start] if a.window_start else [])
        hashes = [ac.question_hash(c) for (c,) in con.execute(q, args)]
        content = {"leaf": leaf, "reason": a.reason,
                   "window": {"start": a.window_start, "end": rev[0]},
                   "act_hashes": hashes, "declared_at": ac.now_utc()}
        if not a.reason: raise _die("reason_required")   # public row, reason field
        spriv = ac.load_priv(a.priv)
        # L6: the writer is set (signer's writer id), never None.
        v = _put(con, leaf, "act_invalidation", content,
                 ac.sign_body(spriv, content), kd.writer_id_of_pub(ac.pub_b64_of(spriv)))
        return {"ok": True, "kind": "act_invalidation", "acts": len(hashes),
                "reason": a.reason, "version": v}
    print(json.dumps(_tx(_con(a.db), run)))

def cmd_dispute(a):
    def run(con):
        if a.anchor_priv:
            # lattice: dispute eligible from the paired leaf OR its anchor.
            apub = ac.pub_b64_of(ac.load_priv(a.anchor_priv))
            signer, sid = a.anchor_priv, lg.key_id_of(apub)
        else:
            lpriv = ac.load_priv(a.leaf_priv); lpub = ac.pub_b64_of(lpriv)
            signer, sid = a.leaf_priv, lg.key_id_of(lpub)
        leaf = lg.key_id_of(ac.pub_b64_of(ac.load_priv(a.leaf_priv))) if a.leaf_priv else sid
        act = _active(con, leaf)
        if not act: raise _die("no_active_pairing")
        if not _signer_ok("pair_dispute", "anchor" if a.anchor_priv else "paired-leaf"):
            raise _die("signer_ineligible")
        paired = json.loads(act[1]).get("leaf")
        if sid != paired and sid != json.loads(act[1]).get("anchor"):
            raise _die("dispute_ineligible")   # only the paired leaf or its anchor
        r = _latest(con, leaf, ("pair_dispute", "leaf_unpair"))
        if r and r[0] == "pair_dispute": raise _die("dispute_open")   # one open dispute per leaf
        content = {"leaf": leaf, "disputed_at": ac.now_utc(), "by": sid}
        v = _put(con, leaf, "pair_dispute", content, ac.sign_body(ac.load_priv(signer), content),
                 kd.writer_id_of_pub(sid.split(":", 2)[2]))
        return {"ok": True, "kind": "pair_dispute", "key": leaf, "version": v}
    print(json.dumps(_tx(_con(a.db), run)))

def cmd_checkin(a):
    """Ruling 3 (cold succession): write-as-check-in on schedule - a renewal mint
    re-stamps the cold root (RFC5011 expired-root exception)."""
    a.renewal = True
    return cmd_mint(a)

def cmd_dig(a):
    con = _con(a.db); lpriv = ac.load_priv(a.leaf_priv)
    act = _active(con, lg.key_id_of(ac.pub_b64_of(lpriv))); con.close()
    if not act: raise _die("no_active_pairing")
    print(json.dumps({"ok": True, "pairing": unseal(lpriv, _pub_of(json.loads(act[1]).get("anchor")), act[1])}))

def cmd_linkage(a):
    con = _con(a.db); act = _active(con, lg.key_id_of(a.leaf_pub))
    deg = _tombstoned(con, json.loads(act[1]).get("anchor")) if act else False
    con.close()
    state = "no-link" if not act else "link-exists-undisclosed"
    print(json.dumps({"ok": True, "linkage_state": state, "degraded": deg}))
def main():
    ap = argparse.ArgumentParser(description="dual-anchor identity write path + linkage reader")
    ap.add_argument("--db", required=True)
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("pair"); p.add_argument("--anchor-priv", required=True); p.add_argument("--leaf-priv", required=True); p.add_argument("--tier", default=None)
    p = sub.add_parser("mint"); p.add_argument("--cold-priv", required=True); p.add_argument("--hot-pub", required=True); p.add_argument("--root-ref", required=True); p.add_argument("--pin", default=COLD_PIN); p.add_argument("--renewal", action="store_true")
    p = sub.add_parser("revoke-anchor"); p.add_argument("--pub", required=True); p.add_argument("--priv", required=True); p.add_argument("--reason", default="revoked")
    p = sub.add_parser("unpair"); p.add_argument("--leaf-priv", required=True); p.add_argument("--reason", default=None)
    p = sub.add_parser("quorum"); p.add_argument("--vouch-priv", required=True); p.add_argument("--target", required=True)
    p = sub.add_parser("promote"); p.add_argument("--leaf-priv", required=True); p.add_argument("--anchor-priv", default=None); p.add_argument("--vouch-priv", action="append", default=[])
    p = sub.add_parser("collapse"); p.add_argument("--leaf-priv", required=True)
    p = sub.add_parser("invalidate"); p.add_argument("--pub", required=True); p.add_argument("--leaf", required=True); p.add_argument("--priv", required=True); p.add_argument("--reason", required=True); p.add_argument("--window-start", default=None)
    p = sub.add_parser("dispute"); p.add_argument("--leaf-priv", required=True); p.add_argument("--anchor-priv", default=None)
    p = sub.add_parser("dig"); p.add_argument("--leaf-priv", required=True)
    p = sub.add_parser("linkage"); p.add_argument("--leaf-pub", required=True)
    p = sub.add_parser("checkin"); p.add_argument("--cold-priv", required=True); p.add_argument("--hot-pub", required=True); p.add_argument("--root-ref", required=True); p.add_argument("--pin", default=COLD_PIN)
    a = ap.parse_args()
    {"pair": cmd_pair, "mint": cmd_mint, "revoke-anchor": cmd_revoke_anchor, "unpair": cmd_unpair,
     "quorum": cmd_quorum, "promote": cmd_promote, "collapse": cmd_collapse, "invalidate": cmd_invalidate,
     "dispute": cmd_dispute, "dig": cmd_dig, "linkage": cmd_linkage, "checkin": cmd_checkin}[a.cmd](a)

if __name__ == "__main__":
    main()