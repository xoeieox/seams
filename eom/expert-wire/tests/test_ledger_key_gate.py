#!/usr/bin/env python3
"""Test battery for the ledger-key gate on /api/ask (epic 04c, leg v3n).

Names each verification item from the design note + F13 extensions:
  1. bare request (no key/sig)            -> 400 bare_request
  2. valid sig + seeded key               -> 200 reply
  3. valid sig + unseeded key             -> 402 deposit_first
  4. bad sig + known key                  -> 403 bad_signature
  5. ledger down (missing/locked/corrupt) -> 503 ledger_unavailable, no forward
  6. flood keyed requests                 -> bucket still 429s (stacking proof)
  7. seed keys accepted on day one        -> door not empty
  8. replay (same signed request twice)   -> 403 replay            [F13]
  9. ts-skew (stale/future ts)            -> 400 ts_skew           [F13]
 10. malformed-key                        -> 400 malformed_key     [F13]
 11. ledger lock/timeout                  -> 503 (detail=locked)   [F13]
 12. bucket ordering: shape-before-bucket; bare requests never
     consume tokens, keyed requests do                             [F2/F13]
 13. tombstone revocation                 -> revoked key not admitted
 14. expired lease                        -> lease key not admitted forever
 15. deposit path (F4): POST /api/deposit admits a new key (F7
     agent-may-deposit-its-own).

Harness: the face runs IN-PROCESS on an ephemeral loopback port with synth and
append_attest stubbed, so every gate path is exercised over real HTTP without
the corpus lane. Buckets are isolated per test via CF-Connecting-IP (F3).
"""
import json, os, sqlite3, subprocess, sys, tempfile, threading, time, unittest
import http.client
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives import serialization

HERE = os.path.dirname(os.path.abspath(__file__))
BIN = os.path.join(HERE, "..", "bin")
sys.path.insert(0, BIN)
import attest_core as ac
import ledger_gate as lg
import key_deposit as kd
import reach_server as rs

LAB_KEY = os.path.join(HERE, "..", "dogfood", "keys", "lab.key")
OMAP = os.path.join(HERE, "..", "config", "owner-map.json")
ERAH_PUB = os.path.join(HERE, "..", "config", "erah.pub.b64")


def boot_ledger():
    fd, db = tempfile.mkstemp(suffix=".db")
    os.close(fd)
    subprocess.run([sys.executable, os.path.join(BIN, "ledger_bootstrap.py"), db],
                   capture_output=True, check=True)
    return db


def new_key():
    priv = Ed25519PrivateKey.generate()
    return priv, ac.pub_b64_of(priv)


def foreign_sig(body):
    """Signature by a key that is NOT the one in the body (bad-sig cases)."""
    return ac.sign_body(new_key()[0], body)


def signed_ask(priv, pub, question="gate probe?", ts=None, opt_out=False, key=None, sig=None):
    body = {"question": question, "opt_out": opt_out,
            "ts": ts if ts is not None else time.time(),
            "key": key if key is not None else lg.key_id_of(pub)}
    body["sig"] = sig if sig is not None else ac.sign_body(priv, body)
    return body


class GateServer:
    """In-process face: real HTTP, stubbed synth/attest, isolated bucket per IP."""

    def __init__(self, db):
        self.db = db
        old_state = dict(rs.STATE)
        rs.STATE.update({"ledger": db, "key": LAB_KEY,
                         "answer_home": tempfile.mkdtemp(),
                         "owner_map": OMAP, "erah_pub": ERAH_PUB,
                         "gate_log": os.path.join(tempfile.mkdtemp(), "g.jsonl"),
                         "namespace": "km-qa", "corpus_head_ref": "test-head"})
        old_synth, old_att = rs.synth, rs.append_attest
        rs.synth = lambda q: {"question": q, "artifact_text": "t", "hits": [], "citations": []}
        rs.append_attest = lambda ans, opt_out, seat=None: {
            "ok": True, "version": 1, "question_hash": "h"}
        self.srv = rs.ThreadingHTTPServer(("127.0.0.1", 0), rs.H)
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        threading.Thread(target=rs.consume_queue, daemon=True).start()

        def restore():
            rs.STATE.clear(); rs.STATE.update(old_state)
            rs.synth, rs.append_attest = old_synth, old_att
            self.srv.shutdown(); self.srv.server_close()
        self.addCleanup_restore = restore

    def post(self, path, body, ip="9.9.9.1"):
        # http.client, not urllib: the exec env proxies urllib and rejects loopback.
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=15)
        conn.request("POST", path, body=json.dumps(body),
                     headers={"content-type": "application/json",
                              "CF-Connecting-IP": ip})
        r = conn.getresponse()
        data = r.read().decode()
        conn.close()
        return r.status, (json.loads(data) if data else {})


class TestLedgerKeyGate(unittest.TestCase):
    def setUp(self):
        lg.reset_replay_cache()
        self.db = boot_ledger()
        self.srv = GateServer(self.db)
        self.addCleanup(self.srv.addCleanup_restore)
        self.priv, self.pub = new_key()
        kd.append_deposit(self.db, self.pub, ac.sign_body(self.priv, kd.deposit_envelope(self.pub)))

    # 1. bare request
    def test_bare_request_400(self):
        code, body = self.srv.post("/api/ask", {"question": "hi?"}, ip="9.0.0.1")
        self.assertEqual(code, 400)
        self.assertEqual(body["error"], "bare_request")

    # 2. valid sig + seeded key -> 200
    def test_seeded_key_200(self):
        code, body = self.srv.post("/api/ask", signed_ask(self.priv, self.pub), ip="9.0.0.2")
        self.assertEqual(code, 200, body)
        self.assertIn("reply", body)

    # 3. valid sig + unseeded key -> 402 deposit_first
    def test_unseeded_key_402(self):
        _, pub2 = new_key()
        code, body = self.srv.post("/api/ask", signed_ask(self.priv, pub2), ip="9.0.0.3")
        self.assertEqual(code, 402)
        self.assertEqual(body["error"], "deposit_first")
        self.assertIn("hint", body)   # F4: hint names the deposit path

    # 4. bad sig + known key -> 403 bad_signature
    def test_bad_sig_403(self):
        body = signed_ask(self.priv, self.pub)
        body["sig"] = foreign_sig(body)   # signed by a foreign key
        code, out = self.srv.post("/api/ask", body, ip="9.0.0.4")
        self.assertEqual(code, 403)
        self.assertEqual(out["error"], "bad_signature")

    # 5. ledger down: missing / corrupt -> 503, no forward (locked in test 11)
    def test_ledger_missing_503(self):
        srv = GateServer(os.path.join(tempfile.mkdtemp(), "no-such.db"))
        self.addCleanup(srv.addCleanup_restore)
        code, body = srv.post("/api/ask", signed_ask(self.priv, self.pub), ip="9.0.0.5")
        self.assertEqual(code, 503)
        self.assertEqual(body["error"], "ledger_unavailable")
        self.assertEqual(body["detail"], "missing")

    def test_ledger_corrupt_503(self):
        fd, db = tempfile.mkstemp(suffix=".db")
        os.write(fd, b"this is not a sqlite database\x00\xff\x00")
        os.close(fd)
        srv = GateServer(db)
        self.addCleanup(srv.addCleanup_restore)
        code, body = srv.post("/api/ask", signed_ask(self.priv, self.pub), ip="9.0.0.6")
        self.assertEqual(code, 503)
        self.assertEqual(body["detail"], "corrupt")

    # 6. flood keyed requests -> bucket still 429s (stacking proof)
    def test_keyed_flood_still_429(self):
        seen_429 = False
        for i in range(rs.TOKEN_BUCKET + 4):
            body = signed_ask(self.priv, self.pub, question=f"flood {i}?")
            code, _ = self.srv.post("/api/ask", body, ip="9.0.0.7")
            if code == 429:
                seen_429 = True
        self.assertTrue(seen_429, "keyed flood never hit the bucket: gate replaced it?")

    # 7. seed keys accepted on day one (ledger_seed deposits Erah's name key)
    def test_day_one_seed_admitted(self):
        priv, pub = new_key()
        fd, pubfile = tempfile.mkstemp(); os.write(fd, pub.encode()); os.close(fd)
        fd, privfile = tempfile.mkstemp()
        os.write(fd, priv.private_bytes(serialization.Encoding.PEM,
                                        serialization.PrivateFormat.PKCS8,
                                        encryption_algorithm=serialization.NoEncryption())
                 .decode().encode())
        os.close(fd)
        db2 = boot_ledger()
        r = subprocess.run([sys.executable, os.path.join(BIN, "ledger_seed.py"),
                            "--db", db2, "--erah-pub", pubfile, "--erah-priv", privfile],
                           capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("name-key", json.loads(r.stdout)["seeded"])
        srv = GateServer(db2)
        self.addCleanup(srv.addCleanup_restore)
        code, body = srv.post("/api/ask", signed_ask(priv, pub), ip="9.0.0.8")
        self.assertEqual(code, 200, body)   # door not empty on day one

    # 8. replay [F13]
    def test_replay_403(self):
        body = signed_ask(self.priv, self.pub)
        code1, _ = self.srv.post("/api/ask", body, ip="9.0.0.9")
        self.assertEqual(code1, 200)
        code2, out = self.srv.post("/api/ask", body, ip="9.0.0.9")
        self.assertEqual(code2, 403)
        self.assertEqual(out["error"], "replay")

    # 9. ts-skew [F13]
    def test_ts_skew_400(self):
        now = time.time()
        for bad_ts in (now - lg.TS_SKEW_WINDOW - 60, now + lg.TS_SKEW_WINDOW + 60):
            code, out = self.srv.post("/api/ask", signed_ask(self.priv, self.pub, ts=bad_ts),
                                      ip="9.0.0.10")
            self.assertEqual(code, 400)
            self.assertEqual(out["error"], "ts_skew")

    # 10. malformed-key [F13]
    def test_malformed_key_400(self):
        for bad_key in ("key:ed25519:!!!not-b64!!!", "hello", "key:rsa:abc", ""):
            body = signed_ask(self.priv, self.pub, key=bad_key if bad_key else None)
            if not bad_key:
                body.pop("key")
            code, out = self.srv.post("/api/ask", body, ip="9.0.0.11")
            self.assertEqual(code, 400)
            self.assertIn(out["error"], ("malformed_key", "bare_request"))

    # 11. ledger lock/timeout [F13/F6]
    def test_ledger_locked_503(self):
        holder = sqlite3.connect(self.db, timeout=0.1)
        holder.execute("BEGIN EXCLUSIVE")
        holder.execute("INSERT INTO seams_ledger (key, version, content, kind, appended_at)"
                       " VALUES ('lockprobe', 1, '{}', 'memory', 'x')")
        t0 = time.time()
        code, body = self.srv.post("/api/ask", signed_ask(self.priv, self.pub), ip="9.0.0.12")
        holder.rollback(); holder.close()
        self.assertEqual(code, 503)
        self.assertEqual(body["detail"], "locked")
        self.assertGreaterEqual(time.time() - t0, lg.LEDGER_LOOKUP_TIMEOUT * 0.9)

    # 12. bucket ordering [F2/F13]: shape rejects never touch the bucket; keyed do.
    def test_bucket_ordering(self):
        for i in range(rs.TOKEN_BUCKET + 5):
            code, _ = self.srv.post("/api/ask", {"question": "bare?"}, ip="9.0.0.13")
            self.assertEqual(code, 400)   # bare: rejected at shape, bucket untouched
        code, _ = self.srv.post("/api/ask", signed_ask(self.priv, self.pub), ip="9.0.0.13")
        self.assertEqual(code, 200)       # bucket still full after bare flood

    # 13. tombstone revocation (F5)
    def test_revoked_key_not_admitted(self):
        kd.append_revocation(self.db, self.pub, ac.sign_body(self.priv, {"revoked": True}),
                             "rotated out")
        code, out = self.srv.post("/api/ask", signed_ask(self.priv, self.pub), ip="9.0.0.14")
        self.assertEqual(code, 402)
        self.assertEqual(out["detail"], "revoked")

    # 14. expired lease not admitted forever (F5)
    def test_expired_lease_not_admitted(self):
        priv, pub = new_key()
        lease = "2026-12-15T00:00:00.000Z"
        kd.append_deposit(self.db, pub,
                          ac.sign_body(priv, kd.deposit_envelope(pub, lease, "neo")),
                          lease_until=lease, agent="neo")
        code, out = self.srv.post("/api/ask", signed_ask(priv, pub), ip="9.0.0.15")
        self.assertEqual(code, 402)
        self.assertEqual(out["detail"], "lease_expired")

    # 15. deposit path (F4) + agent-may-deposit-its-own (F7)
    def test_deposit_path_admits_key(self):
        priv, pub = new_key()
        dep = {"pub": pub, "ts": time.time()}
        dep["sig"] = ac.sign_body(priv, dep)
        code, body = self.srv.post("/api/deposit", dep, ip="9.0.0.16")
        self.assertEqual(code, 200, body)
        self.assertEqual(body["key"], lg.key_id_of(pub))
        code, body = self.srv.post("/api/ask", signed_ask(priv, pub), ip="9.0.0.16")
        self.assertEqual(code, 200, body)

    def test_deposit_bad_sig_403(self):
        priv, pub = new_key()
        dep = {"pub": pub}
        dep["sig"] = foreign_sig(dep)
        code, out = self.srv.post("/api/deposit", dep, ip="9.0.0.17")
        self.assertEqual(code, 403)
        self.assertEqual(out["error"], "bad_signature")

    # unit: lookup statuses + failure enumeration (F6)
    def test_lookup_statuses(self):
        _, pub2 = new_key()
        self.assertEqual(lg.lookup(self.db, lg.key_id_of(pub2))[0], "absent")
        self.assertEqual(lg.lookup(self.db, lg.key_id_of(self.pub))[0], "admitted")
        self.assertEqual(lg.lookup("/no/such/db.db", lg.key_id_of(self.pub))[0], "missing")


if __name__ == "__main__":
    unittest.main()
