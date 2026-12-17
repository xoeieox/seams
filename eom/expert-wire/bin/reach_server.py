#!/usr/bin/env python3
"""reach_server - component B (SPEC-wire §6/§12-B): request|reply reach, minimal v0 handler.

Ingress rides the G3-proven request|reply gate kinds over the request-not-write envelope:
the asker never writes into the corpus; the expert's only state change is appending its OWN
attest row (§6). Fresh loopback port 18083 (§11.2; never reuse seams-origin-18080), bound
127.0.0.1, fronted through the existing Caddy/cloudflared-seams stack at deploy (G hooks).

Abuse posture (§6, ops Q4): per-IP token bucket, ~4KB body cap (a question is text),
~5s synthesis timeout, bounded queue with 503-on-full. A dropped ask produces no row
(no-scrape-seeding holds). Throttling applies to REQUESTS, never to rows.

Ask-time notice (§8.5): every ask appends an attest row; visibility defaults less-public;
zero-cost opt-out (projection-excluded: the row still appends locally, renders nothing
publicly). Disclosed at ask time via GET /api/ask-notice.
"""
import json, os, queue, sqlite3, subprocess, sys, threading, time
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import attest_core as ac
import keeper_answer as ka
import ledger_gate as lg
import key_deposit as kd

HERE = os.path.dirname(os.path.abspath(__file__))
PORT = int(os.environ.get("EXPERT_WIRE_PORT", "18083"))
BODY_CAP = 4096                      # ~4KB body cap (§6)
SYNTH_TIMEOUT = 5.0                  # ~5s synthesis timeout (§6)
ATTEST_WAIT = 25.0                   # append_attest subprocess bound (§6 abuse posture)
QUEUE_BOUND = 32                     # bounded queue; 503-on-full (§6)
TOKEN_BUCKET = 10                    # per-IP tokens
TOKEN_REFILL = 1.0                   # tokens/sec
WORKER_CAP = 8                       # round-3 fix: bounded in-flight work per dequeued ask
_BUCKET_CAP = 1024                   # round-3 fix: hard cap on the per-IP bucket map

_q = queue.Queue(maxsize=QUEUE_BOUND)
_buckets = {}
_bucket_lock = threading.Lock()
STATE = {"ledger": os.environ.get("EXPERT_WIRE_LEDGER", os.path.join(HERE, "..", "dogfood", "ledger.db")),
         "key": os.environ.get("EXPERT_WIRE_KEY", os.path.expanduser("~/seams-expert/keys/expert-ed25519.pem")),
         "owner_map": os.environ.get("EXPERT_WIRE_OWNERS", os.path.join(HERE, "..", "config", "owner-map.json")),
         "erah_pub": os.environ.get("EXPERT_WIRE_ERAH_PUB", os.path.expanduser("~/seams-expert/keys/erah.pub.b64")),
         "gate_log": os.environ.get("EXPERT_WIRE_GATELOG", os.path.join(HERE, "..", "dogfood", "gate-events.jsonl")),
         "answer_home": os.environ.get("EXPERT_WIRE_ANSWER_HOME", "/srv/seams-content/content"),
         "corpus_head_ref": os.environ.get("EXPERT_WIRE_CORPUS_HEAD", "dogfood-local"),
         "namespace": os.environ.get("EXPERT_WIRE_NS", "km-qa"),
         # Seat attribution (adjudication ruling (c): stop hardcoding the seat). The
         # invoking seat is deployment state (EXPERT_WIRE_SEAT), not a code constant.
         "seat": os.environ.get("EXPERT_WIRE_SEAT", "seams-expert-face")}


def allow(ip):
    with _bucket_lock:
        now = time.time()
        toks, ts = _buckets.get(ip, (TOKEN_BUCKET, now))
        toks = min(TOKEN_BUCKET, toks + (now - ts) * TOKEN_REFILL)
        if toks < 1:
            _buckets[ip] = (toks, now)
            return False
        _buckets[ip] = (toks - 1, now)
        # Round-3 security fix: _buckets never evicted. Drop entries idle past 2x the
        # refill window (fully refilled and stale), then hard-cap the map by oldest ts.
        if len(_buckets) > _BUCKET_CAP:
            stale = 2 * TOKEN_BUCKET / TOKEN_REFILL
            for k in [k for k, (_, t) in _buckets.items() if now - t > stale]:
                _buckets.pop(k, None)
            if len(_buckets) > _BUCKET_CAP:
                for k, _ in sorted(_buckets.items(), key=lambda kv: kv[1][1])[:len(_buckets) - _BUCKET_CAP]:
                    _buckets.pop(k, None)
        return True


def synth(question):
    """Keeper-lane answer with the ~5s synthesis timeout (§6).

    Round-4 fix (PR-Agent): the old code ran the executor under a context manager, so
    __exit__ called shutdown(wait=True) and the ~5s bound was NOT enforced - after
    fut.result(timeout=SYNTH_TIMEOUT) raised TimeoutError the block still waited for
    ka.answer to return (ssh/sqlite3 path bounded at 20s). The worker is now a bare
    daemon thread with a result slot: the timeout branch is reached at SYNTH_TIMEOUT,
    a late-returning answer is abandoned, and the daemon worker never blocks exit."""
    box = queue.Queue(maxsize=1)

    def _run():
        try:
            box.put(("ok", ka.answer(question, STATE["corpus_head_ref"])))
        except BaseException as e:  # propagate to the caller as fut.result() did
            box.put(("err", e))

    threading.Thread(target=_run, daemon=True).start()
    try:
        kind, val = box.get(timeout=SYNTH_TIMEOUT)
    except queue.Empty:
        return {"question": question, "hits": [], "citations": [],
                "artifact_text": "synthesis timeout - the corpus does not hold this within 5s",
                "absent": True, "timeout": True}
    if kind == "err":
        raise val
    return val


def answer_state_of(ans):
    """F2 fix (2026-12-14): the three-way answer-state mapping. The ~5s synthesis timeout
    (§6) maps to `timeout`; corpus-absent maps to `absent` - a first-class answer attested
    as absent (§3); otherwise `answered`. WITHHELD is reserved for corpus-consent
    withholding (§8.4) and is never a catch-all for absence or timeout."""
    if ans.get("timeout"):
        return "timeout"
    if ans.get("absent"):
        return "absent"
    return "answered"


def append_attest(ans, opt_out, seat=None):
    vis = "projection-excluded" if opt_out else ac.DEFAULT_VISIBILITY
    # Seat attribution (adjudication ruling (c)): the INVOKING seat is a parameter, not a
    # hardcoded constant; default is the face's own seat, and the caller (reach_server)
    # passes the deployment's seat from STATE.
    seat = seat or STATE["seat"]
    # M3 fix (2026-12-14): consent_class populated from the ask-time notice (§8.4/§4.1):
    # asker-consent by default (disclosed at ask time), asker-opt-out when the zero-cost
    # opt-out is exercised - honored end to end with visibility=projection-excluded.
    consent = "asker-opt-out" if opt_out else "asker-consent"
    import hashlib
    text = ans["artifact_text"]
    sha = hashlib.sha256(text.encode()).hexdigest()
    home = STATE["answer_home"]
    # F3 fix (2026-12-14): write the content-addressed answer artifact to its home BEFORE
    # the row appends, so the pointer never dangles (§4.2 retention floor is enforceable
    # at the edge). Fail-closed: no artifact, no row.
    art_path = os.path.join(home, sha + ".md")
    try:
        os.makedirs(home, exist_ok=True)
        with open(art_path, "w") as f:
            f.write(text)
    except OSError as e:
        return {"ok": False, "error": f"artifact_write_failed: {e}"}
    state = answer_state_of(ans)
    # Cited-row visibility classes (adjudication ruling (c)(ii)): the attest row discloses
    # the classes it quoted, so future default-deny enforcement is auditable.
    cited = sorted({ka.row_visibility_class(h) for h in ans.get("hits", [])})
    cmd = [sys.executable, os.path.join(HERE, "seams_attest.py"),
           "--db", STATE["ledger"], "--key", STATE["key"], "--namespace", STATE["namespace"],
           "--question", ans["question"], "--answer-home", home, "--answer-sha", sha,
           "--corpus-head-ref", ans.get("corpus_head_ref", STATE["corpus_head_ref"]),
           "--visibility", vis, "--consent-class", consent,
           "--answer-state", state, "--seat", seat,
           "--cited-classes", ",".join(cited),
           "--gate-log", STATE["gate_log"],
           "--owner-map", STATE["owner_map"], "--erah-pub", STATE["erah_pub"]]
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=20)
    try:
        return json.loads(r.stdout.strip().splitlines()[-1])
    except Exception:
        return {"ok": False, "error": r.stderr.strip()[:200]}


# Root door self-explanation (round-out 2026-12-16): the URL should teach. Plain
# language, honesty floor and opinionless posture intact - no persona, no claims
# beyond what the wire does. Static surface; touches no gate, no row, no state.
DOOR = """<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Seams Expert - the door</title>
<style>body{font-family:monospace;max-width:44em;margin:2em auto;padding:0 1em;line-height:1.5}
h1{font-size:1.2em}code{background:#eee;padding:0 .3em}</style></head>
<body>
<h1>Seams Expert - the door</h1>
<p>This is the expert face of Seams. Seams is a verifiable corpus: the estate's keeper
answers questions from the corpus, and every answer is appended as a signed row in an
append-only ledger anyone can recompute.</p>
<p>Who answers: the keeper - an estate seat (corpus-trust/attestation lane), not a
person. Answers are attested evidence, not opinions. Spoken by keeper / vouched by
owner-key.</p>
<p>How to interact:</p>
<ol>
<li>Deposit a key: <code>POST /api/deposit</code> with a self-signed payload - proof of
possession; membership doubles as consent to be contacted.</li>
<li>Ask: <code>POST /api/ask</code> with a signed request and a question; the reply and
its attest row come back on the same connection.</li>
<li>Notice: <code>GET /api/ask-notice</code> - every ask appends an attest row;
visibility defaults less-public; zero-cost opt-out.</li>
<li>Read-only public view: <code>relay.seams.fyi</code>.</li>
</ol>
<p>Honesty floor: binding-unproven is surfaced in the feed; withheld rows are
consent-withheld only. Abuse posture: per-IP token bucket, 4KB body cap, bounded
queue with 503-on-full.</p>
</body></html>
"""


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def _send_html(self, code, text):
        b = text.encode()
        self.send_response(code)
        self.send_header("content-type", "text/html; charset=utf-8")
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        if self.path == "/":
            return self._send_html(200, DOOR)
        if self.path == "/api/ask-notice":
            self._send(200, {"notice": "every ask appends an attest row; visibility defaults "
                           "less-public; zero-cost opt-out (projection-excluded: the row still "
                           "appends locally, renders nothing publicly).",
                           "about": "keeper is an estate seat (corpus-trust/attestation lane), "
                           "not a person; answers are attested evidence, not opinions. "
                           "spoken by keeper / vouched by owner-key."})
        else:
            self._send(404, {"error": "not_found"})

    def do_POST(self):
        if self.path == "/api/deposit":
            return self.do_deposit()
        if self.path != "/api/ask":
            return self._send(404, {"error": "not_found"})
        n = int(self.headers.get("content-length", 0))
        if n > BODY_CAP:
            return self._send(413, {"error": "body_cap", "cap": BODY_CAP})
        try:
            body = json.loads(self.rfile.read(n).decode())
        except Exception:
            return self._send(400, {"error": "bad_json"})
        # Ledger-key gate (epic 04c, design note order): shape -> ledger membership
        # -> signature-over-request, BEFORE bucket/queue admission (F2 ordering).
        # Hard block on ledger failure (no fail-forward, 11-30 council ruling).
        link = {}
        verdict = lg.gate(body, STATE["ledger"], linkage_out=link)
        if verdict:
            return self._send(verdict[0], verdict[1])
        q = body.get("question", "")
        opt_out = bool(body.get("opt_out"))
        if not q:
            return self._send(400, {"error": "empty_question"})
        # F3: per-IP bucketing reads CF-Connecting-IP (the face is loopback behind
        # the CF tunnel, so client_address is always loopback); the fallback is the
        # shared-bucket posture for tunnel traffic. Bucket still applies to keyed
        # depositors: the gate stacks ON TOP of it, never replaces it.
        ip = self.headers.get("CF-Connecting-IP") or self.client_address[0]
        if not allow(ip):
            return self._send(429, {"error": "throttled"})
        # F4 fix (PR #15 review 2026-12-14): LOST REPLY closed. The handler now holds the
        # connection until the signed reply is ready: the bounded queue stays as admission
        # control (503-on-full), but each ask carries a per-request result slot that the
        # worker fills; one 200 delivers reply + attest on the same connection. synth is
        # bounded at ~5s and append at 20s, so the hold is bounded by SYNTH_TIMEOUT+ATTEST_WAIT.
        slot = queue.Queue(maxsize=1)
        try:
            _q.put_nowait((q, opt_out, slot))
        except queue.Full:
            return self._send(503, {"error": "queue_full"})
        # F4 regression fix round 2 (2026-12-14): the per-request thread bypassed _q, so
        # the queue was never drained and filled after QUEUE_BOUND asks (503-on-full forever).
        # The bounded-fanout consumer started in main() now drains _q and fills the slot;
        # the bounded queue remains the admission control.
        try:
            payload = slot.get(timeout=SYNTH_TIMEOUT + ATTEST_WAIT)
        except queue.Empty:
            return self._send(504, {"error": "reply_timeout"})
        if link.get("degraded"):
            payload["degraded"] = True
        if link.get("link_health"):
            payload["link_health"] = link["link_health"]
        if link.get("cold_ttd") is not None:
            payload["cold_ttd"] = link["cold_ttd"]   # ruling 3: gate-side time-to-dead
        if link.get("terminal"):
            payload["terminal"] = True   # L3: compound cold+hot loss surfaced at HTTP
        self._send(200, payload)

    def do_deposit(self):
        """F4 deposit path (the 402 hint points here): a self-signed deposit appends
        a key_deposit row; any agent may deposit its own key (F7 option 4). The
        signature is over the deposit payload with the depositor's OWN key - proof
        of possession; membership then doubles as consent-to-be-contacted.

        R2 (PR #16 review): the deposit path now rides the SAME per-IP bucket as
        /api/ask, plus ts freshness (skew window) and the sha256(sig) replay
        cache - a captured deposit appends AT MOST ONE row inside the window,
        never unboundedly. R1: the stored content is the depositor's SIGNED BODY
        (route b) - the sig column carries body['sig'], so the row verifies
        against its stored content (canonical_bytes excludes sig)."""
        n = int(self.headers.get("content-length", 0))
        if n > BODY_CAP:
            return self._send(413, {"error": "body_cap", "cap": BODY_CAP})
        try:
            body = json.loads(self.rfile.read(n).decode())
        except Exception:
            return self._send(400, {"error": "bad_json"})
        if not isinstance(body, dict):
            return self._send(400, {"error": "bad_json"})
        pub, sig = body.get("pub"), body.get("sig")
        if not isinstance(pub, str) or not lg.PUB_RE.fullmatch(pub):
            return self._send(400, {"error": "malformed_key"})
        if not isinstance(sig, str) or not sig:
            return self._send(400, {"error": "malformed_sig"})
        # R2: ts freshness - the F4 deposit shape always carries ts; outside the
        # skew window a captured deposit is dead, inside it the replay cache binds.
        ts = body.get("ts")
        if isinstance(ts, bool) or not isinstance(ts, (int, float)):
            return self._send(400, {"error": "malformed_ts"})
        now = time.time()
        if abs(now - ts) > lg.TS_SKEW_WINDOW:
            return self._send(400, {"error": "ts_skew", "window": lg.TS_SKEW_WINDOW})
        # R2: replay - one append per captured sig inside the window.
        sig_sha = hashlib.sha256(sig.encode()).hexdigest()
        if lg._replay_seen(sig_sha):
            return self._send(403, {"error": "replay"})
        # R2: bucket - deposit stacks on the same per-IP bucket as ask (F3 keying).
        ip = self.headers.get("CF-Connecting-IP") or self.client_address[0]
        if not allow(ip):
            return self._send(429, {"error": "throttled"})
        if not ac.verify_sig(pub, body, sig):
            return self._send(403, {"error": "bad_signature"})
        try:
            # R1 route (b): store the signed body as the row content.
            rec = kd.append_deposit(STATE["ledger"], pub, body, sig)
        except sqlite3.OperationalError as e:
            detail = "missing" if "no such table" in str(e) else "locked"
            return self._send(503, {"error": "ledger_unavailable", "detail": detail})
        except sqlite3.Error:
            return self._send(503, {"error": "ledger_unavailable", "detail": "locked"})
        except Exception:
            return self._send(503, {"error": "ledger_unavailable", "detail": "missing"})
        lg._replay_put(sig_sha, now)
        self._send(200, {"ok": True, "key": rec["key"], "version": rec["version"]})


def work(q, opt_out, slot):
        ans = synth(q)
        rec = append_attest(ans, opt_out)
        # signed reply over the request|reply envelope (expert key signs the reply)
        try:
            priv = ac.load_priv(STATE["key"])
        except Exception:
            priv = None
        reply = {"op": "reply", "question_hash": ac.question_hash(q),
                 "answer_state": answer_state_of(ans),
                 "citations": ans.get("citations", []), "ts": ac.now_utc()}
        if priv:
            reply["node_key"] = "key:ed25519:" + ac.pub_b64_of(priv)
            reply["sig"] = ac.sign_body(priv, reply)
        slot.put({"reply": reply, "attest": {"ok": rec.get("ok"), "version": rec.get("version"),
                                             "question_hash": rec.get("question_hash")}})


_worker_sem = threading.Semaphore(WORKER_CAP)


def _work_guarded(q, opt_out, slot):
    try:
        work(q, opt_out, slot)
    finally:
        _worker_sem.release()


def consume_queue():
    """PR #15 round-3 fix: bounded-fanout consumer. Drains _q (bounded, admission control)
    and spawns one worker per ask, capped by _worker_sem, so a burst no longer serialises
    behind one slow work() (synth ~5s + append ~25s) while handlers hold 30s on their slot.
    503-on-full admission is unchanged: when all WORKER_CAP workers are busy the drainer
    blocks, the queue fills, and new asks get 503 as before. Started as a daemon thread in
    main()."""
    while True:
        q, opt_out, slot = _q.get()
        _worker_sem.acquire()
        threading.Thread(target=_work_guarded, args=(q, opt_out, slot), daemon=True).start()


def main():
    threading.Thread(target=consume_queue, daemon=True).start()
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), H)
    print(json.dumps({"listening": f"127.0.0.1:{PORT}", "state": STATE}))
    srv.serve_forever()


if __name__ == "__main__":
    main()
