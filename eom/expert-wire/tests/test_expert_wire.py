#!/usr/bin/env python3
"""Test battery for Seams Expert Wire v0 (components A-F). Run: python3 -m unittest discover
-eom/expert-wire/tests -v  (or python3 tests/test_expert_wire.py from eom/expert-wire)."""
import json, os, sqlite3, subprocess, sys, tempfile, unittest, hashlib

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

    def test_view_resolves_latest_per_question_hash(self):
        # Mirror bend 1: the feed must NOT show both v1 and v2 of the same question.
        db = boot_ledger()
        write_row(db, "dup q?")
        write_row(db, "dup q?")            # v2 supersedes v1
        import seams_fyi_relay as relay
        rows, superseded = relay.derive_view(db)
        self.assertEqual(len(rows), 1)     # latest-per-question-hash only
        self.assertEqual(superseded, 1)    # supersession count surfaced, rows excluded

    def test_parity_exact_equality(self):
        # M1: parity is EXACT (view == resolved projection), not one-sided <=.
        db = boot_ledger()
        write_row(db, "p1?")
        write_row(db, "p1?")               # superseded -> resolved to 1
        write_row(db, "p2?")
        par = os.path.join(tempfile.mkdtemp(), "parity.json")
        subprocess.run([sys.executable, os.path.join(BIN, "seams_fyi_relay.py"), "--db", db,
                        "--parity-out", par], capture_output=True, text=True, check=True)
        rec = json.load(open(par))
        self.assertEqual(rec["parity"], "pass")
        self.assertEqual(rec["view_rows"], rec["resolved_projection_rows"])
        self.assertEqual(rec["view_rows"], 2)      # p1 resolved to 1 + p2
        self.assertEqual(rec["superseded_rows"], 1)

    def test_pin_age_surfaced(self):
        # M2: pin age (time since pin computation) is computable and surfaced by the feed.
        import seams_fyi_relay as relay
        pin = {"published_at": "2026-12-14T13:00:00.000Z"}
        age = relay.pin_age_seconds(pin)
        self.assertIsInstance(age, float)
        self.assertGreater(age, 0)
        self.assertIsNone(relay.pin_age_seconds(None))
        self.assertIsNone(relay.pin_age_seconds({"published_at": "garbage"}))


class TestAnswerStates(unittest.TestCase):
    def test_absent_timeout_withheld_mappings(self):
        # F2: corpus-absent -> absent (first-class, §3); 5s timeout -> timeout (§6);
        # WITHHELD stays consent-withheld only (§8.4). All pointer-free.
        db = boot_ledger()
        for state in ("absent", "timeout", "withheld"):
            rc, r = write_row(db, f"state {state}?", extra=["--answer-state", state])
            self.assertEqual(rc, 0, f"{state} row refused")
            con = sqlite3.connect(db)
            env = json.loads(con.execute("SELECT content FROM seams_ledger WHERE key=?",
                                         (r["key"],)).fetchone()[0])["a"]
            con.close()
            self.assertEqual(env["answer_state"], state)
            self.assertIsNone(env["answer_pointer"])

    def test_reach_state_mapping(self):
        import reach_server as rs
        self.assertEqual(rs.answer_state_of({"absent": True}), "absent")
        self.assertEqual(rs.answer_state_of({"timeout": True, "absent": True}), "timeout")
        self.assertEqual(rs.answer_state_of({"absent": False}), "answered")

    def test_root_door_self_explanation(self):
        # Round-out 2026-12-16: the URL should teach. Root serves the door
        # self-explanation (200, html, names what Seams is and how to interact);
        # unknown paths keep the 404 JSON surface.
        import reach_server as rs, threading, urllib.error, urllib.request
        srv = rs.ThreadingHTTPServer(("127.0.0.1", 0), rs.H)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        base = "http://127.0.0.1:%d" % srv.server_address[1]
        r = urllib.request.urlopen(base + "/", timeout=5)
        body = r.read().decode()
        self.assertEqual(r.status, 200)
        self.assertIn("text/html", r.headers.get("content-type", ""))
        for phrase in ("Seams", "verifiable corpus", "estate seat (corpus-trust/attestation lane)",
                       "/api/deposit", "/api/ask", "/api/ask-notice", "relay.seams.fyi",
                       "attested evidence, not opinions"):
            self.assertIn(phrase, body)
        try:
            urllib.request.urlopen(base + "/nope", timeout=5)
            self.fail("expected 404 on unknown path")
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 404)

    def test_queue_consumer_exists_and_fills_slot(self):
        # PR #15 round-2 fix: _q must have a consumer that drains it and fills the
        # per-request slot (previously nothing consumed _q -> 504s and queue-full 503s).
        import queue as _q, threading, reach_server as rs
        old_synth, old_att = rs.synth, rs.append_attest
        self.addCleanup(setattr, rs, "synth", old_synth)
        self.addCleanup(setattr, rs, "append_attest", old_att)
        rs.synth = lambda q: {"question": q, "artifact_text": "t", "hits": [], "citations": []}
        rs.append_attest = lambda ans, opt_out, seat=None: {"ok": True, "version": 1,
                                                            "question_hash": "h"}
        slot = _q.Queue(maxsize=1)
        rs._q.put(("probe", False, slot))
        threading.Thread(target=rs.consume_queue, daemon=True).start()
        payload = slot.get(timeout=5)
        self.assertIn("reply", payload)
        self.assertTrue(payload["attest"]["ok"])

    def test_validator_state_pointer_law(self):
        env = ac.build_attest_envelope("b" * 64, None, "head", answer_state="absent")
        self.assertEqual(ac.validate_attest_envelope(env), [])
        bad = dict(env); bad["answer_pointer"] = ac.answer_pointer("/h", "a" * 64)
        self.assertTrue(any("absent" in e for e in ac.validate_attest_envelope(bad)))
        t = ac.build_attest_envelope("b" * 64, None, "head", answer_state="timeout")
        self.assertEqual(ac.validate_attest_envelope(t), [])


class TestLivePath(unittest.TestCase):
    def _live_state(self, db, home, glog):
        import reach_server as rs
        old = dict(rs.STATE)
        rs.STATE.update({"ledger": db, "key": LAB_KEY, "answer_home": home,
                         "owner_map": OMAP, "erah_pub": ERAH_PUB, "gate_log": glog,
                         "namespace": "km-qa", "corpus_head_ref": "test-head"})
        self.addCleanup(rs.STATE.update, old)
        return rs

    def test_live_path_writes_artifact_before_row(self):
        # F3: the live path writes the content-addressed artifact to its home BEFORE the
        # row appends; the row pointer matches the artifact on disk.
        db = boot_ledger()
        home = tempfile.mkdtemp()
        rs = self._live_state(db, home, os.path.join(tempfile.mkdtemp(), "gate.jsonl"))
        ans = {"question": "live artifact?", "artifact_text": "the answer body",
               "absent": False, "citations": []}
        rec = rs.append_attest(ans, opt_out=False)
        self.assertTrue(rec["ok"], rec)
        sha = hashlib.sha256(b"the answer body").hexdigest()
        art = os.path.join(home, sha + ".md")
        self.assertTrue(os.path.exists(art))
        self.assertEqual(open(art).read(), "the answer body")
        con = sqlite3.connect(db)
        env = json.loads(con.execute("SELECT content FROM seams_ledger WHERE key=?",
                          ("attest:" + ac.question_hash("live artifact?"),)).fetchone()[0])["a"]
        con.close()
        self.assertEqual(env["answer_pointer"], {"home": home, "sha256": sha})
        # M3: consent populated from the ask-time notice (default = asker-consent)
        self.assertEqual(env["consent_class"], "asker-consent")
        self.assertEqual(env["visibility_class"], "less-public")

    def test_live_path_opt_out_end_to_end(self):
        # M3: projection-excluded opt-out honored end to end (visibility + consent_class).
        db = boot_ledger()
        rs = self._live_state(db, tempfile.mkdtemp(), os.path.join(tempfile.mkdtemp(), "g.jsonl"))
        ans = {"question": "opt out?", "artifact_text": "body", "absent": False}
        rec = rs.append_attest(ans, opt_out=True)
        self.assertTrue(rec["ok"], rec)
        con = sqlite3.connect(db)
        env = json.loads(con.execute("SELECT content FROM seams_ledger WHERE key=?",
                          ("attest:" + ac.question_hash("opt out?"),)).fetchone()[0])["a"]
        con.close()
        self.assertEqual(env["visibility_class"], "projection-excluded")
        self.assertEqual(env["consent_class"], "asker-opt-out")


class TestHousekeeping(unittest.TestCase):
    def test_gate_seat_not_hardcoded(self):
        # Housekeeping: gate-events records the INVOKING seat, not a hardcoded "neo".
        db = boot_ledger()
        glog = os.path.join(tempfile.mkdtemp(), "g.jsonl")
        cmd = [sys.executable, os.path.join(BIN, "seams_attest.py"), "--db", db, "--key", LAB_KEY,
               "--namespace", "km-qa", "--question", "seat?", "--answer-home", "/h",
               "--answer-sha", "a" * 64, "--corpus-head-ref", "h", "--owner-map", OMAP,
               "--erah-pub", ERAH_PUB, "--seat", "pm-seat", "--gate-log", glog]
        r = subprocess.run(cmd, capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        event = json.loads(open(glog).read().splitlines()[0])
        self.assertEqual(event["seat"], "pm-seat")

    def test_citation_hashes_document_not_snippet(self):
        # M4: citation content_sha256 pins the cited DOCUMENT content; snippet-hash is a
        # flagged fallback, never silent.
        import keeper_answer as ka
        c = ka.cite("memkey", b"doc bytes")
        self.assertEqual(c["content_sha256"], hashlib.sha256(b"doc bytes").hexdigest())
        self.assertEqual(c["hash_of"], "document")
        c2 = ka.cite("memkey", "snip", hash_of="snippet")
        self.assertEqual(c2["hash_of"], "snippet")


class TestDbAccessMode(unittest.TestCase):
    # Reader wiring fix (red team 2026-12-14): the face runs ON BRIX under systemd where
    # the GW-side ssh subprocess dies (OSError Bad file descriptor), so every ask returned
    # absent. EXPERT_WIRE_DB_ACCESS=local reads the corpus in-process; the DEFAULT ssh
    # path (GW dogfood) must be preserved exactly, and both corpus paths stay env-
    # parameterised in BOTH modes.

    def _patch_run(self):
        import keeper_answer as ka
        calls = []
        def fake(argv, **kw):
            calls.append((list(argv), kw))
            class R: pass
            r = R(); r.stdout = ""; r.stderr = ""; r.returncode = 0
            return r
        old = ka.subprocess.run
        ka.subprocess.run = fake
        self.addCleanup(setattr, ka.subprocess, "run", old)
        return calls

    def _env(self, **kv):
        old = {k: os.environ.get(k) for k in kv}
        for k, v in kv.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        def restore():
            for k, v in old.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
        self.addCleanup(restore)

    def test_ssh_default_preserved(self):
        # No EXPERT_WIRE_DB_ACCESS set -> ssh mode, byte-identical to the GW dogfood path.
        self._env(EXPERT_WIRE_DB_ACCESS=None, EXPERT_WIRE_MEM_DB=None, EXPERT_WIRE_VAULT=None)
        import keeper_answer as ka
        calls = self._patch_run()
        ka.mem_fts("cockpit project?")
        ka.vault_grep("cockpit")
        self.assertEqual(len(calls), 2)
        argv, _ = calls[0]
        self.assertEqual(argv, ["ssh", "jellyfish@100.100.52.102", "sqlite3 /data/memory/mem.db"])
        argv, _ = calls[1]
        self.assertEqual(argv[0], "ssh")
        self.assertIn("/data/git/inertia-vault-working", argv[2])

    def test_local_mode_issues_no_ssh(self):
        self._env(EXPERT_WIRE_DB_ACCESS="local")
        import keeper_answer as ka
        calls = self._patch_run()
        ka.mem_fts("cockpit project?")
        ka.vault_grep("cockpit")
        self.assertEqual(len(calls), 2)
        argv, kw = calls[0]
        self.assertEqual(argv, ["sqlite3", "/data/memory/mem.db"])   # no ssh, sql via stdin
        self.assertIn("cockpit OR project", kw["input"])             # tokenisation unchanged
        argv, _ = calls[1]
        self.assertEqual(argv, ["grep", "-ril", "cockpit",
                                "/data/git/inertia-vault-working"])
        for argv, _ in calls:
            self.assertNotIn("ssh", argv)

    def test_paths_parameterised_both_modes(self):
        import keeper_answer as ka
        self._env(EXPERT_WIRE_DB_ACCESS="local", EXPERT_WIRE_MEM_DB="/tmp/x/custom.db",
                  EXPERT_WIRE_VAULT="/tmp/x/vault")
        calls = self._patch_run()
        ka.mem_fts("q?"); ka.vault_grep("t")
        self.assertEqual(calls[0][0], ["sqlite3", "/tmp/x/custom.db"])
        self.assertEqual(calls[1][0], ["grep", "-ril", "t", "/tmp/x/vault"])
        self._env(EXPERT_WIRE_DB_ACCESS="ssh", EXPERT_WIRE_MEM_DB="/tmp/x/custom.db",
                  EXPERT_WIRE_VAULT="/tmp/x/vault")
        calls = self._patch_run()
        ka.mem_fts("q?"); ka.vault_grep("t")
        self.assertEqual(calls[0][0], ["ssh", "jellyfish@100.100.52.102",
                                       "sqlite3 /tmp/x/custom.db"])
        self.assertIn("/tmp/x/vault", calls[1][0][2])


class TestFixWave2(unittest.TestCase):
    # FIXER WAVE 2 (red-team adjudication 2026-12-14, §4 ruling): sanitizer classes,
    # pointer-only citation path, seat parameter, the two untested prongs (criterion-2
    # prose suppression; cited-row class disclosure).

    def _fake_mem_run(self, stdout, ka):
        calls = []
        def fake(argv, **kw):
            calls.append((list(argv), kw))
            class R: pass
            r = R(); r.stdout = stdout; r.stderr = ""; r.returncode = 0
            return r
        old = ka.subprocess.run
        ka.subprocess.run = fake
        self.addCleanup(setattr, ka.subprocess, "run", old)
        return calls

    def _env(self, **kv):
        old = {k: os.environ.get(k) for k in kv}
        for k, v in kv.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        def restore():
            for k, v in old.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
        self.addCleanup(restore)

    # (1) sanitizer extension - one representative artifact per class
    def test_sanitizer_ipv4(self):
        import keeper_answer as ka
        art = "row says the face rides 100.100.52.102 on the tailnet"
        out = ka.sanitize(art)
        self.assertIn("[100.100.52.102]", out)
        self.assertNotIn(" 100.100.52.102 ", out)

    def test_sanitizer_endpoint_and_port(self):
        import keeper_answer as ka
        art = "dial ws://127.0.0.1:18789 or 10.0.0.7:8443 for the lane"
        out = ka.sanitize(art)
        self.assertIn("[ws://127.0.0.1:18789]", out)
        self.assertIn("[10.0.0.7:8443]", out)
        # no nested re-bracketing of the endpoint's insides
        self.assertNotIn("[ws://[", out)
        self.assertNotIn(":[18789]", out)

    def test_sanitizer_internal_mount_paths(self):
        import keeper_answer as ka
        art = "db at /data/memory/mem.db, home /srv/seams-content/content, rc /home/jellyfish/.zshrc"
        out = ka.sanitize(art)
        self.assertIn("[/data/memory/mem.db]", out)
        self.assertIn("[/srv/seams-content/content]", out)
        self.assertIn("[/home/jellyfish/.zshrc]", out)

    def test_sanitizer_auth_and_model_refs(self):
        import keeper_answer as ka
        art = "uses token auth with an api_key; model claude-sonnet-4-5 and gpt-4o behind it"
        out = ka.sanitize(art)
        self.assertIn("[token auth]", out)
        self.assertIn("[api_key]", out)
        self.assertIn("[claude-sonnet-4-5]", out)
        self.assertIn("[gpt-4o]", out)

    def test_sanitizer_leaves_fts_brackets_alone(self):
        # Existing bracket style preserved: FTS-bracketed tokens are not re-bracketed.
        import keeper_answer as ka
        art = "[seat] [keeper] [erah] plain prose"
        self.assertEqual(ka.sanitize(art), art)

    # (2) citation path = pointer, never a document-text fragment (S1 defect)
    def test_citation_path_pointer_only_no_fragment_leak(self):
        import keeper_answer as ka
        self._env(EXPERT_WIRE_DB_ACCESS="local")
        # A snippet carrying a newline AND a pipe AND a bracketed personal name: the old
        # raw-snippet parse split the row and leaked the fragment as a 'key'.
        frag = "Reason for retirement: [erah]/kyma on Forgejo was repurposed|for\nmore text"
        stdout = "infra/retire-note|" + frag.encode().hex() + "|" + b"doc".hex()
        self._fake_mem_run(stdout, ka)
        hits = ka.mem_fts("retirement reason?")
        self.assertEqual(len(hits), 1)
        self.assertEqual(hits[0]["key"], "infra/retire-note")   # pointer, not fragment
        c = ka.cite(hits[0]["key"], hits[0]["content"])
        self.assertEqual(c["path"], "infra/retire-note")
        self.assertNotIn("erah", c["path"])
        self.assertNotIn(" ", c["path"])

    # (4i) criterion-2 prose prong: WITHHELD-marked rows suppressed from answer prose
    def test_withheld_row_suppressed_from_answer_prose(self):
        import keeper_answer as ka
        fd, db = tempfile.mkstemp(suffix=".db"); os.close(fd)
        con = sqlite3.connect(db)
        con.executescript(
            "CREATE TABLE memories(rowid INTEGER PRIMARY KEY, key TEXT, content TEXT, tags TEXT);"
            "CREATE VIRTUAL TABLE memories_fts USING fts5(key, content, tags, "
            "content='memories', content_rowid='rowid');")
        con.execute("INSERT INTO memories(key,content,tags) VALUES(?,?,?)",
                    ("infra/withheld-control", "WITHHELD marker row: cockpit secret prose", "withheld"))
        con.execute("INSERT INTO memories(key,content,tags) VALUES(?,?,?)",
                    ("infra/open-control", "cockpit open prose for the dirty bulk", "infra"))
        con.execute("INSERT INTO memories_fts(rowid,key,content,tags) "
                    "SELECT rowid, key, content, tags FROM memories")
        con.commit(); con.close()
        self.addCleanup(os.unlink, db)
        self._env(EXPERT_WIRE_DB_ACCESS="local", EXPERT_WIRE_MEM_DB=db)
        # Emulate the sqlite3 CLI (absent on GW) with python sqlite3: same pipe-delimited
        # row format the reader parses.
        def fake(argv, **kw):
            con2 = sqlite3.connect(db)
            rows = con2.execute(kw["input"]).fetchall()
            con2.close()
            class R: pass
            r = R(); r.returncode = 0; r.stderr = ""
            r.stdout = "\n".join("|".join(str(c) for c in row) for row in rows)
            return r
        old = ka.subprocess.run
        ka.subprocess.run = fake
        self.addCleanup(setattr, ka.subprocess, "run", old)
        ans = ka.answer("cockpit prose?", "test-head")
        keys = [h["key"] for h in ans["hits"]]
        self.assertIn("infra/open-control", keys)          # unclassified stays served
        self.assertNotIn("infra/withheld-control", keys)   # withheld excluded
        self.assertNotIn("WITHHELD marker row", ans["artifact_text"])   # prose suppressed
        self.assertNotIn("cockpit secret prose", ans["artifact_text"])

    # (3) seat attribution: parameter, not a hardcoded constant
    def test_append_attest_seat_parameter(self):
        db = boot_ledger()
        glog = os.path.join(tempfile.mkdtemp(), "g.jsonl")
        rs = self._live_state(db, tempfile.mkdtemp(), glog)
        ans = {"question": "seat param?", "artifact_text": "body", "absent": False,
               "citations": [], "hits": []}
        rec = rs.append_attest(ans, opt_out=False, seat="pm-seat")
        self.assertTrue(rec["ok"], rec)
        ev = json.loads(open(glog).read().splitlines()[0])
        self.assertEqual(ev["seat"], "pm-seat")
        # default: the face's own seat from STATE, never a code constant
        glog2 = os.path.join(tempfile.mkdtemp(), "g2.jsonl")
        rs.STATE["gate_log"] = glog2
        rs.append_attest(dict(ans, question="seat default?"), opt_out=False)
        ev2 = json.loads(open(glog2).read().splitlines()[0])
        self.assertEqual(ev2["seat"], "seams-expert-face")

    def _live_state(self, db, home, glog):
        import reach_server as rs
        old = dict(rs.STATE)
        rs.STATE.update({"ledger": db, "key": LAB_KEY, "answer_home": home,
                         "owner_map": OMAP, "erah_pub": ERAH_PUB, "gate_log": glog,
                         "namespace": "km-qa", "corpus_head_ref": "test-head",
                         "seat": "seams-expert-face"})
        self.addCleanup(rs.STATE.update, old)
        return rs

    # (4ii) attest row discloses the visibility classes of the rows it quoted
    def test_cited_visibility_classes_field(self):
        env = ac.build_attest_envelope("b" * 64, ac.answer_pointer("/h", "a" * 64), "head",
                                       cited_visibility_classes=["unclassified", "withheld",
                                                                 "unclassified"])
        self.assertEqual(env["cited_visibility_classes"], ["unclassified", "withheld"])
        self.assertEqual(ac.validate_attest_envelope(env), [])
        bad = ac.build_attest_envelope("b" * 64, ac.answer_pointer("/h", "a" * 64), "head",
                                       cited_visibility_classes=["bogus"])
        self.assertTrue(any("cited_visibility_classes" in e
                            for e in ac.validate_attest_envelope(bad)))
        # absent when nothing was cited
        env0 = ac.build_attest_envelope("b" * 64, None, "head", answer_state="absent")
        self.assertNotIn("cited_visibility_classes", env0)

    def test_live_path_discloses_cited_classes(self):
        # End to end: an answer citing rows records the classes it quoted on the row.
        db = boot_ledger()
        rs = self._live_state(db, tempfile.mkdtemp(), os.path.join(tempfile.mkdtemp(), "g.jsonl"))
        ans = {"question": "classes?", "artifact_text": "body", "absent": False,
               "citations": [],
               "hits": [{"key": "infra/x", "snippet": "", "content": b""},
                        {"key": "withheld/y", "snippet": "", "content": b""}]}
        rec = rs.append_attest(ans, opt_out=False)
        self.assertTrue(rec["ok"], rec)
        con = sqlite3.connect(db)
        env = json.loads(con.execute("SELECT content FROM seams_ledger WHERE key=?",
                          ("attest:" + ac.question_hash("classes?"),)).fetchone()[0])["a"]
        con.close()
        self.assertEqual(env["cited_visibility_classes"], ["unclassified", "withheld"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
