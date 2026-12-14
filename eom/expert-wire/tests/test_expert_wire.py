#!/usr/bin/env python3
"""Test battery for Seams Expert Wire v0 (components A-F). Run: python3 -m unittest discover
-eom/expert-wire/tests -v  (or python3 tests/test_expert_wire.py from eom/expert-wire)."""
import json, os, sqlite3, subprocess, sys, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
BIN = os.path.join(HERE, "..", "bin")
sys.path.insert(0, BIN)
import attest_core as ac

LAB_KEY = os.path.join(HERE, "..", "dogfood", "keys", "lab.key")
OMAP = os.path.join(HERE, "..", "config", "owner-map.json")
ERAH_PUB = os.path.join(HERE, "..", "config", "erah.pub.b64")


def boot_ledger():
    fd, db = tempfile.mkstemp(suffix=".db")
    os.close(fd)
    subprocess.run([sys.executable, os.path.join(BIN, "ledger_bootstrap.py"), db],
                   capture_output=True, check=True)
    return db


def write_row(db, question, vis="less-public", key=LAB_KEY, extra=None):
    cmd = [sys.executable, os.path.join(BIN, "seams_attest.py"), "--db", db, "--key", key,
           "--namespace", "km-qa", "--question", question, "--answer-home", "/srv/seams-content/content",
           "--answer-sha", "a" * 64, "--corpus-head-ref", "test-head", "--visibility", vis,
           "--owner-map", OMAP, "--erah-pub", ERAH_PUB]
    if extra:
        cmd += extra
    r = subprocess.run(cmd, capture_output=True, text=True)
    return r.returncode, json.loads(r.stdout) if r.stdout.strip() else {}


class TestCore(unittest.TestCase):
    def test_canonical_bytes_and_sig_roundtrip(self):
        body = {"b": 2, "a": {"z": 1, "y": [3, None]}, "sig": "IGNORED"}
        cb = ac.canonical_bytes(body)
        self.assertNotIn(b"IGNORED", cb)
        self.assertTrue(cb.startswith(b'{"a":{"y":[3,null],"z":1},"b":2}'))

    def test_sig_verify(self):
        priv = ac.load_priv(LAB_KEY)
        body = {"x": 1}
        sig = ac.sign_body(priv, body)
        self.assertTrue(ac.verify_sig(ac.pub_b64_of(priv), body, sig))
        body["x"] = 2
        self.assertFalse(ac.verify_sig(ac.pub_b64_of(priv), body, sig))

    def test_question_hash_deterministic(self):
        self.assertEqual(ac.question_hash("q?"), ac.question_hash("q?"))
        self.assertNotEqual(ac.question_hash("q?"), ac.question_hash("q!"))

    def test_validator_rejects(self):
        env = ac.build_attest_envelope("b" * 64, ac.answer_pointer("/h", "a" * 64), "head")
        self.assertEqual(ac.validate_attest_envelope(env), [])
        bad = dict(env); bad["binding"] = "verifiable"
        self.assertTrue(any("binding" in e for e in ac.validate_attest_envelope(bad)))
        bad2 = dict(env); del bad2["consent_class"]
        self.assertTrue(any("consent_class" in e for e in ac.validate_attest_envelope(bad2)))
        wh = ac.build_attest_envelope("b" * 64, None, "head", answer_state="withheld")
        self.assertEqual(ac.validate_attest_envelope(wh), [])
        wh_bad = ac.build_attest_envelope("b" * 64, ac.answer_pointer("/h", "a" * 64), "head",
                                          answer_state="withheld")
        self.assertTrue(any("withheld" in e for e in ac.validate_attest_envelope(wh_bad)))

    def test_projection_rule(self):
        self.assertTrue(ac.in_public_projection({"visibility_class": "public"}))
        self.assertTrue(ac.in_public_projection({"visibility_class": "less-public"}))
        self.assertFalse(ac.in_public_projection({"visibility_class": "projection-excluded"}))

    def test_render_binding_visible(self):
        env = ac.build_attest_envelope("b" * 64, ac.answer_pointer("/h", "a" * 64), "head")
        r = ac.render_row(env)
        self.assertEqual(r["binding"], "binding-unproven")   # visible-in-feed (R9)

    def test_canonical_bytes_nonascii_matches_js(self):
        # JS JSON.stringify leaves non-ASCII raw; Python json.dumps escapes by default.
        # The node-one plane verifies sigs over JS canonical bytes (REQ-SIGN-1), so the
        # canonical bytes must NOT contain \u escapes (regression: the § in a schema title).
        body = {"t": "§4.1/§4.3"}
        cb = ac.canonical_bytes(body).decode()
        self.assertNotIn("\\u", cb)
        self.assertIn("§", cb)

    def test_pin_empty_range(self):
        self.assertEqual(ac.compute_pin([]), {"range_head_n": 0, "range_head_chain": ac.PIN_EMPTY_HEAD})


class TestWriter(unittest.TestCase):
    def test_append_and_supersession(self):
        db = boot_ledger()
        rc, r1 = write_row(db, "supersession question?")
        self.assertEqual(rc, 0); self.assertEqual(r1["version"], 1)
        self.assertIsNone(r1["supersedes"])
        rc, r2 = write_row(db, "supersession question?")
        self.assertEqual(rc, 0); self.assertEqual(r2["version"], 2)
        self.assertIsNotNone(r2["supersedes"])
        # old row still signature-verifiable, never rewritten
        con = sqlite3.connect(db)
        v1 = con.execute("SELECT content, sig, writer FROM seams_ledger WHERE key=? AND version=1",
                         (r1["key"],)).fetchone()
        con.close()
        self.assertTrue(ac.verify_sig(v1[2], json.loads(v1[0]), v1[1]))
        self.assertNotEqual(r1["canonical_sha"], r2["canonical_sha"])

    def test_default_less_public_and_binding(self):
        db = boot_ledger()
        rc, r = write_row(db, "default vis?")
        self.assertEqual(rc, 0)
        con = sqlite3.connect(db)
        content = con.execute("SELECT content FROM seams_ledger WHERE key=?", (r["key"],)).fetchone()[0]
        con.close()
        env = json.loads(content)["a"]
        self.assertEqual(env["visibility_class"], "less-public")   # fail-closed default
        self.assertEqual(env["binding"], "binding-unproven")

    def test_withheld_row(self):
        db = boot_ledger()
        rc, r = write_row(db, "withheld?", extra=["--withheld"])
        self.assertEqual(rc, 0)
        con = sqlite3.connect(db)
        env = json.loads(con.execute("SELECT content FROM seams_ledger WHERE key=?",
                                     (r["key"],)).fetchone()[0])["a"]
        con.close()
        self.assertEqual(env["answer_state"], "withheld")
        self.assertIsNone(env["answer_pointer"])

    def test_ownerplane_refuse_exit3(self):
        db = boot_ledger()
        cmd = [sys.executable, os.path.join(BIN, "seams_attest.py"), "--db", db, "--key", LAB_KEY,
               "--namespace", "owner", "--question", "x", "--answer-home", "/h", "--answer-sha",
               "a" * 64, "--corpus-head-ref", "h", "--owner-map", OMAP, "--erah-pub", ERAH_PUB]
        r = subprocess.run(cmd, capture_output=True, text=True)
        self.assertEqual(r.returncode, 3)   # owner-plane write with non-Erah key -> hard refusal

    def test_namespace_unmapped_exit5(self):
        db = boot_ledger()
        cmd = [sys.executable, os.path.join(BIN, "seams_attest.py"), "--db", db, "--key", LAB_KEY,
               "--namespace", "no-such-ns", "--question", "x", "--answer-home", "/h", "--answer-sha",
               "a" * 64, "--corpus-head-ref", "h", "--owner-map", OMAP, "--erah-pub", ERAH_PUB]
        r = subprocess.run(cmd, capture_output=True, text=True)
        self.assertEqual(r.returncode, 5)


class TestPublisherRelay(unittest.TestCase):
    def test_pin_and_recompute_and_parity(self):
        db = boot_ledger()
        write_row(db, "pin q?", vis="public")
        write_row(db, "pin q2?", vis="projection-excluded")   # out of the public projection
        pin_file = os.path.join(tempfile.mkdtemp(), "pin.json")
        r = subprocess.run([sys.executable, os.path.join(BIN, "pin_publisher.py"), "--db", db,
                            "--out", pin_file], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0)
        pin = json.load(open(pin_file))
        self.assertEqual(pin["pin_range"], "public-projection")
        self.assertEqual(pin["range_head_n"], 1)   # only the public row is in range
        # independent recompute agrees
        import dogfood_cycle as dc
        recomp = dc.independent_pin_recompute(db, "public-projection")
        self.assertEqual(recomp["range_head_n"], pin["range_head_n"])
        self.assertEqual(recomp["range_head_chain"], pin["range_head_chain"])
        # parity receipt passes; view excludes projection-excluded
        par = os.path.join(tempfile.mkdtemp(), "parity.json")
        subprocess.run([sys.executable, os.path.join(BIN, "seams_fyi_relay.py"), "--db", db,
                        "--parity-out", par], capture_output=True, text=True, check=True)
        rec = json.load(open(par))
        self.assertEqual(rec["parity"], "pass")
        self.assertEqual(rec["view_rows"], 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
