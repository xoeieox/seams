#!/usr/bin/env python3
"""Test battery for the dual-anchor identity leg (seams-dual-anchor-v0, k2r).

Covers the spec-mandated set: re-anchor-after-unpair, dead-cold renewal,
migrated-leaf quorum eligibility, vouch re-seal decryption, pair-by-tombstoned-
anchor rejection, plus a test-local cold-pin fixture (keeps mint write-time
verification off the k1p ops pin install), M-cap, zero-migration, the gate
third state + degraded flag + gate-log line, and collapse throttle/price.
10 tests max (envelope).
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
             "target": None, "vouch_priv": [], "leaf": None, "leaf_pub": None}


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


if __name__ == "__main__":
    unittest.main()