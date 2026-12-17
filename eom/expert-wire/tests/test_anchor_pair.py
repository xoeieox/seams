#!/usr/bin/env python3
"""Test battery for the dual-anchor identity leg (seams-dual-anchor-v0, k2r).

Covers the spec-mandated set: re-anchor-after-unpair, dead-cold renewal,
migrated-leaf quorum eligibility, vouch re-seal decryption, pair-by-tombstoned-
anchor rejection, plus a test-local cold-pin fixture (keeps mint write-time
verification off the k1p ops pin install), M-cap, zero-migration, the gate
third state + degraded flag + gate-log line, and collapse throttle/price.
Fixer pass (PR #17): + C1 tombstoned-cold mint rejection, + C2 write-time trust
debit (collapse + quorum), + L4 K_MAX quorum cap. 18 tests.
"""
import io, contextlib, json, os, sqlite3, subprocess, sys, tempfile, time, unittest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

HERE = os.path.dirname(os.path.abspath(__file__))
BIN = os.path.join(HERE, "..", "bin")
sys.path.insert(0, BIN)
import attest_core as ac
import ledger_gate as lg
import key_deposit as kd
import anchor_pair as ap

_DEFAULTS = {"db": None, "anchor_priv": None, "leaf_priv": None, "tier": None,
             "cold_priv": None, "hot_pub": None, "root_ref": None, "pin": None,
             "renewal": False, "pub": None, "priv": None, "reason": None,
             "target": None, "vouch_priv": [], "leaf": None, "leaf_pub": None,
             "window_start": None}


def boot_ledger():
    fd, db = tempfile.mkstemp(suffix=".db"); os.close(fd)
    subprocess.run([sys.executable, os.path.join(BIN, "ledger_bootstrap.py"), db],
                   capture_output=True, check=True)
    return db


def new_key():
    priv = Ed25519PrivateKey.generate(); return priv, ac.pub_b64_of(priv)


def privfile(priv):
    from cryptography.hazmat.primitives import serialization
    fd, p = tempfile.mkstemp()
    os.write(fd, priv.private_bytes(serialization.Encoding.PEM,
             serialization.PrivateFormat.PKCS8, serialization.NoEncryption())); os.close(fd)
    return p


def deposit(db, priv, pub):
    env = kd.deposit_envelope(pub); kd.append_deposit(db, pub, env, ac.sign_body(priv, env))


def run(cmd, **kw):
    """Invoke an anchor_pair subcommand in-process; return (ok, payload)."""
    base = dict(_DEFAULTS); base.update(kw)
    buf = io.StringIO()
    try:
        with contextlib.redirect_stdout(buf):
            getattr(ap, "cmd_" + cmd)(type("A", (), base)())
        return True, json.loads(buf.getvalue())
    except SystemExit:
        return False, json.loads(buf.getvalue())


class TestAnchorPair(unittest.TestCase):
    def setUp(self):
        self.db = boot_ledger()
        self.cold, self.coldpub = new_key()
        deposit(self.db, self.cold, self.coldpub)
        self.pin = tempfile.mkstemp(suffix=".json")[1]
        json.dump({"cold_pub": self.coldpub}, open(self.pin, "w"))

    # 1. re-anchor-after-unpair: unpair-then-pair sanctioned; second pairing rejected.
    def test_reanchor_after_unpair(self):
        apriv, apub = new_key(); lpriv, lpub = new_key()
        self.assertTrue(run("pair", db=self.db, anchor_priv=privfile(apriv), leaf_priv=privfile(lpriv))[0])
        ok, out = run("pair", db=self.db, anchor_priv=privfile(apriv), leaf_priv=privfile(lpriv))
        self.assertFalse(ok); self.assertEqual(out["error"], "active_pairing_exists")
        self.assertTrue(run("unpair", db=self.db, leaf_priv=privfile(lpriv))[0])
        self.assertTrue(run("pair", db=self.db, anchor_priv=privfile(apriv), leaf_priv=privfile(lpriv))[0])

    # 2. dead-cold renewal: dead cold blocks NEW-hot mints; renewal exception breaks it.
    def test_dead_cold_renewal(self):
        hot1, hot1pub = new_key()
        con = sqlite3.connect(self.db)   # append-only: a stale cold mint stamp, not an UPDATE
        stale = {"hot_pub": hot1pub, "minted_at": "2020-01-01T00:00:00.000Z", "root_ref": "pin"}
        ap._put(con, lg.key_id_of(hot1pub), "anchor_mint", stale,
                ac.sign_body(self.cold, stale), kd.writer_id_of_pub(self.coldpub))
        con.commit(); con.close()
        hot2, hot2pub = new_key()
        ok, out = run("mint", db=self.db, cold_priv=privfile(self.cold), hot_pub=hot2pub,
                      root_ref="pin", pin=self.pin)
        self.assertFalse(ok); self.assertEqual(out["error"], "cold_dead")
        ok, _ = run("mint", db=self.db, cold_priv=privfile(self.cold), hot_pub=hot2pub,
                    root_ref="pin", pin=self.pin, renewal=True)
        self.assertTrue(ok)   # RFC5011 expired-root exception: dead cold MAY re-stamp

    # 3. migrated-leaf quorum eligibility: latest ACTIVE pairing keys eligibility.
    def test_migrated_leaf_quorum_eligibility(self):
        apriv, apub = new_key(); lpriv, lpub = new_key()
        bpriv, bpub = new_key(); mpriv, mpub = new_key()
        run("pair", db=self.db, anchor_priv=privfile(apriv), leaf_priv=privfile(lpriv))
        run("pair", db=self.db, anchor_priv=privfile(bpriv), leaf_priv=privfile(mpriv))
        env = kd.revocation_envelope(apub, "compromised")   # tombstone anchor A
        kd.append_revocation(self.db, apub, env, ac.sign_body(apriv, env))
        ok, out = run("quorum", db=self.db, vouch_priv=privfile(lpriv), target="X")
        self.assertFalse(ok); self.assertEqual(out["error"], "quorum_ineligible")
        con = sqlite3.connect(self.db)   # migrate L to live anchor B
        ap._put(con, lg.key_id_of(lpub), "leaf_migration",
                {"leaf": lg.key_id_of(lpub), "to_anchor": bpub, "migrated_at": ac.now_utc()},
                None, None)
        con.commit(); con.close()
        self.assertTrue(run("quorum", db=self.db, vouch_priv=privfile(lpriv), target="X")[0])

    # 4. vouch re-seal decryption: vouching leaf reads the migration re-seal, not the original.
    def test_vouch_reseal_decryption(self):
        apriv, apub = new_key(); lpriv, lpub = new_key()
        v = [new_key() for _ in range(3)]
        run("pair", db=self.db, anchor_priv=privfile(apriv), leaf_priv=privfile(lpriv))
        for i, (vp, vpub) in enumerate(v):   # vouches under DISTINCT anchors (B, C, D)
            run("pair", db=self.db, anchor_priv=privfile(new_key()[0]), leaf_priv=privfile(vp))
        for vp, _ in v:
            run("quorum", db=self.db, vouch_priv=privfile(vp), target=lg.key_id_of(lpub))
        ok, out = run("promote", db=self.db, leaf_priv=privfile(lpriv),
                      vouch_priv=[privfile(vp) for vp, _ in v])
        self.assertTrue(ok)
        con = sqlite3.connect(self.db)
        row = con.execute("SELECT content FROM seams_ledger WHERE kind='leaf_migration' "
                          "AND key=? ORDER BY version DESC LIMIT 1", (lg.key_id_of(lpub),)).fetchone()
        orig = con.execute("SELECT content FROM seams_ledger WHERE kind='key_pairing' AND key=? "
                           "ORDER BY version DESC LIMIT 1", (lg.key_id_of(lpub),)).fetchone()[0]
        con.close()
        reseals = json.loads(row[0])["reseals"]
        payload = ap.unseal(v[0][0], ac.pub_b64_of(lpriv), reseals[lg.key_id_of(v[0][1])])
        self.assertEqual(payload["to_anchor"], ac.pub_b64_of(lpriv))
        with self.assertRaises(ValueError):   # vouching leaf cannot decrypt the ORIGINAL blob
            ap.unseal(v[0][0], apub, json.loads(orig)["sealed"])

    # 5. pair-by-tombstoned-anchor rejection.
    def test_pair_by_tombstoned_anchor(self):
        apriv, apub = new_key(); lpriv, lpub = new_key()
        env = kd.revocation_envelope(apub, "rotated")
        kd.append_revocation(self.db, apub, env, ac.sign_body(apriv, env))
        ok, out = run("pair", db=self.db, anchor_priv=privfile(apriv), leaf_priv=privfile(lpriv))
        self.assertFalse(ok); self.assertEqual(out["error"], "tombstoned_signer")

    # 6. zero migration: append-only triggers intact, old rows parse, new kinds coexist.
    def test_zero_migration(self):
        con = sqlite3.connect(self.db)
        trg = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='trigger'")}
        self.assertIn("seams_ledger_no_update", trg); self.assertIn("seams_ledger_no_delete", trg)
        with self.assertRaises(sqlite3.IntegrityError):
            con.execute("UPDATE seams_ledger SET tags='x'")
        con.rollback()   # release the aborted write transaction before the next writer
        dep = con.execute("SELECT content FROM seams_ledger WHERE kind='key_deposit' LIMIT 1").fetchone()
        self.assertIn("pub", json.loads(dep[0]))   # old row still parses
        run("pair", db=self.db, anchor_priv=privfile(new_key()[0]), leaf_priv=privfile(new_key()[0]))
        kinds = {r[0] for r in con.execute("SELECT DISTINCT kind FROM seams_ledger")}
        self.assertIn("key_pairing", kinds); con.close()

    # 7. cold-pin fixture: mint verifies against the pinned cold key (test-local pin).
    def test_cold_pin_fixture(self):
        hot, hotpub = new_key()
        self.assertTrue(run("mint", db=self.db, cold_priv=privfile(self.cold), hot_pub=hotpub,
                            root_ref="pin", pin=self.pin)[0])
        wrong = tempfile.mkstemp(suffix=".json")[1]
        json.dump({"cold_pub": new_key()[1]}, open(wrong, "w"))
        ok, out = run("mint", db=self.db, cold_priv=privfile(self.cold), hot_pub=hotpub,
                      root_ref="pin", pin=wrong)
        self.assertFalse(ok); self.assertEqual(out["error"], "pin_mismatch")

    # 8. M-cap: a 9th leaf under one anchor is rejected at write time.
    def test_m_cap(self):
        apriv, apub = new_key()
        for i in range(ap.M):
            self.assertTrue(run("pair", db=self.db, anchor_priv=privfile(apriv),
                                leaf_priv=privfile(new_key()[0]))[0], i)
        ok, out = run("pair", db=self.db, anchor_priv=privfile(apriv), leaf_priv=privfile(new_key()[0]))
        self.assertFalse(ok); self.assertEqual(out["error"], "m_cap")

    # 9. gate third state + degraded + gate-log line.
    def test_gate_third_state(self):
        apriv, apub = new_key(); lpriv, lpub = new_key()
        deposit(self.db, lpriv, lpub)   # leaf is also a gate actor
        run("pair", db=self.db, anchor_priv=privfile(apriv), leaf_priv=privfile(lpriv))
        _, _, link = lg.lookup(self.db, lg.key_id_of(lpub))
        self.assertEqual(link["state"], "link-exists-undisclosed"); self.assertFalse(link["degraded"])
        env = kd.revocation_envelope(apub, "compromised")
        kd.append_revocation(self.db, apub, env, ac.sign_body(apriv, env))
        _, _, link = lg.lookup(self.db, lg.key_id_of(lpub))
        self.assertTrue(link["degraded"])   # derived at read time, never stored
        logf = tempfile.mkstemp(suffix=".jsonl")[1]; old = lg.GATE_LOG; lg.GATE_LOG = logf
        body = {"question": "q?", "opt_out": False, "ts": time.time(), "key": lg.key_id_of(lpub)}
        body["sig"] = ac.sign_body(lpriv, body)
        lg.gate(body, self.db)
        lg.GATE_LOG = old
        line = json.loads(open(logf).read().strip())
        self.assertEqual(line["linkage_state"], "link-exists-undisclosed"); self.assertTrue(line["degraded"])
        run("unpair", db=self.db, leaf_priv=privfile(lpriv))
        _, _, link = lg.lookup(self.db, lg.key_id_of(lpub))
        self.assertIsNone(link)   # retired reads as no-link
        # L2: the no-link answer is logged too (full third-state distribution)
        logf2 = tempfile.mkstemp(suffix=".jsonl")[1]; old2 = lg.GATE_LOG; lg.GATE_LOG = logf2
        body2 = {"question": "q?", "opt_out": False, "ts": time.time(), "key": lg.key_id_of(lpub)}
        body2["sig"] = ac.sign_body(lpriv, body2)
        lg.gate(body2, self.db)
        lg.GATE_LOG = old2
        line2 = json.loads(open(logf2).read().strip())
        self.assertEqual(line2["linkage_state"], "no-link"); self.assertFalse(line2["degraded"])

    # 10. collapse throttle + price: 4th collapse per ANCHOR in window rejected; penalty recorded.
    def test_collapse_throttle_price(self):
        apriv, apub = new_key()
        leaves = [new_key() for _ in range(ap.COLLAPSE_MAX + 1)]
        for lp, _ in leaves:
            run("pair", db=self.db, anchor_priv=privfile(apriv), leaf_priv=privfile(lp))
        for i in range(ap.COLLAPSE_MAX):
            ok, out = run("collapse", db=self.db, leaf_priv=privfile(leaves[i][0]))
            self.assertTrue(ok); self.assertEqual(out["penalty"], ap.COLLAPSE_COST)
        ok, out = run("collapse", db=self.db, leaf_priv=privfile(leaves[ap.COLLAPSE_MAX][0]))
        self.assertFalse(ok); self.assertEqual(out["error"], "collapse_throttled")

    # 11. ruling 1 (dormancy): read-time derived, fifth link-health value; last-act
    # fallback for never-acted leaves; a trust signal, NOT a deadline (still admitted).
    def test_dormancy_read_time(self):
        apriv, apub = new_key(); lpriv, lpub = new_key()
        deposit(self.db, lpriv, lpub)
        run("pair", db=self.db, anchor_priv=privfile(apriv), leaf_priv=privfile(lpriv))
        leaf = lg.key_id_of(lpub)
        _, _, link = lg.lookup(self.db, leaf)
        self.assertEqual(link["link_health"], "healthy")   # acted now -> not dormant
        con = sqlite3.connect(self.db)   # an old attest: last act 40d ago (v3: deposit v1, pairing v2)
        old = "2026-11-06T00:00:00.000Z"
        con.execute("INSERT INTO seams_ledger (key,version,content,tags,kind,appended_at)"
                    " VALUES (?,3,?,'','attest',?)", (leaf, "{}", old))
        con.commit(); con.close()
        _, _, link = lg.lookup(self.db, leaf)
        self.assertEqual(link["link_health"], "dormant")   # derived, never stored
        # never-acted leaf: last-act fallback = the pairing's paired_at (stale -> dormant)
        con = sqlite3.connect(self.db)
        ap._put(con, lg.key_id_of(new_key()[1]), "key_pairing",
                {"anchor": lg.key_id_of(apub), "leaf": "x", "paired_at": old}, None, None)
        con.commit(); con.close()
        stale_leaf = None
        for k, c in sqlite3.connect(self.db).execute(
                "SELECT key,content FROM seams_ledger WHERE kind='key_pairing'"):
            if json.loads(c).get("paired_at") == old: stale_leaf = k
        _, _, link = lg.lookup(self.db, stale_leaf)
        self.assertEqual(link["link_health"], "dormant")   # fallback fired
        # trust signal not deadline: the dormant, deposited leaf is still admitted
        st, _, _ = lg.lookup(self.db, leaf)
        self.assertEqual(st, "admitted")

    # 12. ruling 2 (thief acts): invalidate requires the stolen leaf's future-act
    # tombstone; the declaration is a public row with a reason field; window scoping.
    def test_thief_act_invalidation(self):
        lpriv, lpub = new_key(); leaf = lg.key_id_of(lpub)
        deposit(self.db, lpriv, lpub)
        con = sqlite3.connect(self.db)
        con.execute("INSERT INTO seams_ledger (key,version,content,tags,kind,appended_at)"
                    " VALUES (?,2,?,'','attest',?)", (leaf, "{}", ac.now_utc()))   # v2: deposit is v1
        con.commit(); con.close()
        ok, out = run("invalidate", db=self.db, pub=lpub, leaf=lpub,
                      priv=privfile(lpriv), reason="stolen")
        self.assertFalse(ok); self.assertEqual(out["error"], "no_future_act_tombstone")
        env = kd.revocation_envelope(lpub, "compromised")   # future-act tombstone
        kd.append_revocation(self.db, lpub, env, ac.sign_body(lpriv, env))
        ok, out = run("invalidate", db=self.db, pub=lpub, leaf=lpub,
                      priv=privfile(lpriv), reason="stolen")
        self.assertTrue(ok); self.assertEqual(out["reason"], "stolen")
        con = sqlite3.connect(self.db)
        row = con.execute("SELECT content, writer FROM seams_ledger WHERE kind='act_invalidation'").fetchone()
        con.close()
        self.assertEqual(json.loads(row[0])["reason"], "stolen")   # public reason field
        self.assertEqual(json.loads(row[0])["window"]["end"], env["revoked_at"])
        self.assertTrue(row[1])   # L6: writer set on act_invalidation rows, never None

    # 13. ruling 3 (cold succession): checkin re-stamps a dead cold; compound
    # cold+hot loss is TERMINAL; time-to-dead is in-envelope.
    def test_cold_succession_terminal(self):
        hot1, hot1pub = new_key()
        con = sqlite3.connect(self.db)
        stale = {"hot_pub": hot1pub, "minted_at": "2020-01-01T00:00:00.000Z", "root_ref": "pin"}
        ap._put(con, lg.key_id_of(hot1pub), "anchor_mint", stale,
                ac.sign_body(self.cold, stale), kd.writer_id_of_pub(self.coldpub))
        con.commit(); con.close()
        hot2, hot2pub = new_key()
        ok, _ = run("checkin", db=self.db, cold_priv=privfile(self.cold), hot_pub=hot2pub,
                    root_ref="pin", pin=self.pin)
        self.assertTrue(ok)   # write-as-check-in breaks the dead-cold fixed point
        # compound loss: anchor A tombstoned AND its cold dead -> terminal
        apriv, apub = new_key(); lpriv, lpub = new_key()
        con = sqlite3.connect(self.db)
        ap._put(con, lg.key_id_of(apub), "anchor_mint",
                {"hot_pub": apub, "minted_at": "2020-01-01T00:00:00.000Z", "root_ref": "pin"},
                ac.sign_body(self.cold, {}), kd.writer_id_of_pub(self.coldpub))
        con.commit(); con.close()
        run("pair", db=self.db, anchor_priv=privfile(apriv), leaf_priv=privfile(lpriv))
        env = kd.revocation_envelope(apub, "lost")
        kd.append_revocation(self.db, apub, env, ac.sign_body(apriv, env))
        _, _, link = lg.lookup(self.db, lg.key_id_of(lpub))
        self.assertTrue(link["degraded"]); self.assertTrue(link["terminal"])
        self.assertLessEqual(link["cold_ttd"], 0)   # time-to-dead in-envelope

    # 14. ruling 4 (lattice): dispute eligible from the paired leaf OR its anchor,
    # never a stranger; leaf self-revocation is unconditional (one death path).
    def test_lattice_signer_matrix(self):
        apriv, apub = new_key(); lpriv, lpub = new_key()
        run("pair", db=self.db, anchor_priv=privfile(apriv), leaf_priv=privfile(lpriv))
        opriv, opub = new_key()   # stranger anchor (not this leaf's)
        ok, out = run("dispute", db=self.db, leaf_priv=privfile(lpriv), anchor_priv=privfile(opriv))
        self.assertFalse(ok); self.assertEqual(out["error"], "dispute_ineligible")
        ok, _ = run("dispute", db=self.db, leaf_priv=privfile(lpriv), anchor_priv=privfile(apriv))
        self.assertTrue(ok)   # its own anchor
        l2, l2pub = new_key()
        run("pair", db=self.db, anchor_priv=privfile(apriv), leaf_priv=privfile(l2))
        ok, _ = run("dispute", db=self.db, leaf_priv=privfile(l2))
        self.assertTrue(ok)   # the paired leaf itself (fresh leaf: no open dispute)
        ok, out = run("dispute", db=self.db, leaf_priv=privfile(l2))
        self.assertFalse(ok); self.assertEqual(out["error"], "dispute_open")   # one open dispute per leaf
        # leaf revokes itself unconditionally: no anchor consent needed
        env = kd.revocation_envelope(lpub, "self")
        out = kd.append_revocation(self.db, lpub, env, ac.sign_body(lpriv, env))
        self.assertEqual(out["kind"], "key_revocation")

    # 15. promote quorum-path fan-out stays bounded: only the target's OWN anchor's
    # leaves migrate (regression: the quorum path once fanned out over ALL pairings).
    def test_promote_quorum_fanout_bounded(self):
        apriv, apub = new_key()   # dead anchor A: leaves L1 (target), L2
        l1, l1pub = new_key(); l2, l2pub = new_key()
        run("pair", db=self.db, anchor_priv=privfile(apriv), leaf_priv=privfile(l1))
        run("pair", db=self.db, anchor_priv=privfile(apriv), leaf_priv=privfile(l2))
        bpriv, _ = new_key(); cpriv, _ = new_key(); dpriv, _ = new_key()
        for vp in (bpriv, cpriv, dpriv):   # vouches under DISTINCT anchors B, C, D
            run("pair", db=self.db, anchor_priv=privfile(new_key()[0]), leaf_priv=privfile(vp))
        for vp in (bpriv, cpriv, dpriv):
            run("quorum", db=self.db, vouch_priv=privfile(vp), target=lg.key_id_of(l1pub))
        ok, out = run("promote", db=self.db, leaf_priv=privfile(l1),
                      vouch_priv=[privfile(bpriv), privfile(cpriv), privfile(dpriv)])
        self.assertTrue(ok); self.assertEqual(out["migrated"], 2)   # L1 + L2, not all
        con = sqlite3.connect(self.db)
        mig = {r[0] for r in con.execute(
            "SELECT key FROM seams_ledger WHERE kind='leaf_migration'")}
        con.close()
        self.assertEqual(mig, {lg.key_id_of(l1pub), lg.key_id_of(l2pub)})

    # 16. C1: a mint signed by a TOMBSTONED cold root is rejected at write time
    # (same _tombstoned check cmd_pair/cmd_promote use); checkin inherits it.
    def test_mint_by_tombstoned_cold(self):
        env = kd.revocation_envelope(self.coldpub, "rotated")
        kd.append_revocation(self.db, self.coldpub, env, ac.sign_body(self.cold, env))
        hot, hotpub = new_key()
        ok, out = run("mint", db=self.db, cold_priv=privfile(self.cold), hot_pub=hotpub,
                      root_ref="pin", pin=self.pin)
        self.assertFalse(ok); self.assertEqual(out["error"], "tombstoned_signer")
        ok, out = run("checkin", db=self.db, cold_priv=privfile(self.cold), hot_pub=hotpub,
                      root_ref="pin", pin=self.pin)
        self.assertFalse(ok); self.assertEqual(out["error"], "tombstoned_signer")

    # 17. C2: the collapse penalty is a write-time DEBIT from the identity's
    # recorded trust cost, verified against prior penalties - not a self-declared
    # field; the quorum trust_cost debits the vouching leaf the same way.
    def test_collapse_quorum_trust_debit(self):
        apriv, apub = new_key(); l1, _ = new_key()
        run("pair", db=self.db, anchor_priv=privfile(apriv), leaf_priv=privfile(l1))
        ok, out = run("collapse", db=self.db, leaf_priv=privfile(l1))
        self.assertTrue(ok)
        self.assertEqual(out["trust_balance_after"], ap.TRUST_BASE - ap.COLLAPSE_COST)
        con = sqlite3.connect(self.db)
        row = con.execute("SELECT content FROM seams_ledger WHERE kind='anchor_collapse'").fetchone()
        con.close()
        self.assertEqual(json.loads(row[0])["trust_balance_after"],
                         ap.TRUST_BASE - ap.COLLAPSE_COST)   # debit recorded in the row
        # exhaustion: the DEBIT follows the identity across re-anchors (the
        # per-anchor throttle resets on re-anchor; one-anchor-per-leaf forces it)
        self.assertTrue(run("collapse", db=self.db, leaf_priv=privfile(l1))[0])
        self.assertTrue(run("collapse", db=self.db, leaf_priv=privfile(l1))[0])
        for _ in range(2):   # 2 more after re-anchoring (total debits = TRUST_BASE)
            self.assertTrue(run("unpair", db=self.db, leaf_priv=privfile(l1))[0])
            run("pair", db=self.db, anchor_priv=privfile(new_key()[0]), leaf_priv=privfile(l1))
            self.assertTrue(run("collapse", db=self.db, leaf_priv=privfile(l1))[0])
        self.assertTrue(run("unpair", db=self.db, leaf_priv=privfile(l1))[0])
        run("pair", db=self.db, anchor_priv=privfile(new_key()[0]), leaf_priv=privfile(l1))
        ok, out = run("collapse", db=self.db, leaf_priv=privfile(l1))
        self.assertFalse(ok); self.assertEqual(out["error"], "trust_exhausted")
        # quorum cost debits the vouching leaf too (same ledger)
        v, _ = new_key()
        run("pair", db=self.db, anchor_priv=privfile(new_key()[0]), leaf_priv=privfile(v))
        ok, out = run("quorum", db=self.db, vouch_priv=privfile(v), target="X")
        self.assertTrue(ok)
        self.assertEqual(out["trust_balance_after"], ap.TRUST_BASE - ap.COLLAPSE_COST)

    # 18. L4: the quorum path enforces K_MAX - more than K_MAX distinct-anchor
    # vouches is rejected at write time.
    def test_quorum_k_max(self):
        t, tpub = new_key()
        vouches = []
        for _ in range(ap.K_MAX + 1):
            vp, _ = new_key()
            run("pair", db=self.db, anchor_priv=privfile(new_key()[0]), leaf_priv=privfile(vp))
            run("quorum", db=self.db, vouch_priv=privfile(vp), target=lg.key_id_of(tpub))
            vouches.append(vp)
        ok, out = run("promote", db=self.db, leaf_priv=privfile(t),
                      vouch_priv=[privfile(vp) for vp in vouches])
        self.assertFalse(ok); self.assertEqual(out["error"], "quorum_over")


if __name__ == "__main__":
    unittest.main()