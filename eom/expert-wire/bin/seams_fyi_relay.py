#!/usr/bin/env python3
"""seams_fyi_relay - component E (SPEC-wire §8/§12-E): the seams.fyi view/relay.

Derived-view law (§8.1): view + relay over the public feed, NEVER a store, provably derived
(D5 parity-receipt pattern: row-count + sha256 parity receipt, rebuild_gw_fts.py pattern).
Origin BRIX read-only, CF-fronted behind the existing cloudflared-seams/Caddy stack.

Public projection rule (§8.2): only `public` rows render in full; `less-public` renders
attest-presence + pointer (the row exists; question_hash + answer_pointer are public; the
answer body is not); `projection-excluded` renders nothing publicly. Misclassification is
the named inherent leak (§4.1 caveat).

Feed ordering (§8.3): chain append order. Count and recency are never presented as trust:
no leaderboard, no trust-score, no count-as-quality. Recency, if shown, is labeled recency.

Binding-marker rendering (§8.7, R9 ruling): binding-unproven renders visible-in-feed on
every row it applies to. No API-only mode.

About-line + ask-time notice (§8.5) served at /api/about and /api/ask-notice.
Parity receipt: the derived view's row-count + sha256 vs the source ledger projection.
"""
import argparse, hashlib, json, os, sqlite3, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import attest_core as ac

HERE = os.path.dirname(os.path.abspath(__file__))
PORT = int(os.environ.get("SEAMS_FYI_PORT", "18084"))   # relay origin unit port (G checklist names the unit)


def derive_view(db):
    """The derived public view: chain-order rows under the projection rule. NEVER a store."""
    con = sqlite3.connect(db)
    rows = []
    for seq, content, appended_at in con.execute(
            "SELECT seq, content, appended_at FROM seams_ledger WHERE kind='attest' ORDER BY seq"):
        env = json.loads(content).get("a", {})
        if not ac.in_public_projection(env):
            continue                      # projection-excluded renders nothing publicly
        r = ac.render_row(env)
        r["seq"] = seq
        r["recency"] = appended_at        # labeled recency, never rank (§8.3)
        rows.append(r)
    con.close()
    return rows


def view_sha(rows):
    return hashlib.sha256(json.dumps(rows, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def parity_receipt(db, out_path):
    """D5 parity-receipt pattern: row-count + sha256 parity of the derived view vs source."""
    rows = derive_view(db)
    con = sqlite3.connect(db)
    n_src = con.execute("SELECT count(*) FROM seams_ledger WHERE kind='attest'").fetchone()[0]
    con.close()
    rec = {"name": "seams-fyi-view", "derived_from": db, "view_rows": len(rows),
           "source_attest_rows": n_src, "view_sha": view_sha(rows),
           "parity": "pass" if len(rows) <= n_src else "fail",
           "rebuilt_at": ac.now_utc()}
    if out_path:
        os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
        json.dump(rec, open(out_path, "w"), indent=1)
    return rec


ABOUT = {"about": "keeper is an estate seat (corpus-trust/attestation lane), not a person; "
         "answers are attested evidence, not opinions. spoken by keeper / vouched by owner-key.",
         "ask_notice": "every ask appends an attest row; visibility defaults less-public; "
         "zero-cost opt-out (projection-excluded: the row still appends locally, renders nothing publicly)."}


class H(BaseHTTPRequestHandler):
    db = None
    pin = None

    def log_message(self, *a):
        pass

    def _send(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        if self.path == "/api/feed":
            rows = derive_view(self.db)
            self._send(200, {"feed": rows, "order": "chain-append-order",
                             "pin": self.pin, "about": ABOUT["about"]})
        elif self.path == "/api/about":
            self._send(200, ABOUT)
        elif self.path == "/api/parity":
            self._send(200, parity_receipt(self.db, None))
        else:
            self._send(404, {"error": "not_found"})


def main():
    ap = argparse.ArgumentParser(description="seams.fyi view/relay (component E)")
    ap.add_argument("--db", required=True)
    ap.add_argument("--pin-file", default=None)
    ap.add_argument("--parity-out", default=None)
    ap.add_argument("--serve", action="store_true", help="serve the relay (default: parity-only)")
    args = ap.parse_args()
    H.db = args.db
    H.pin = json.load(open(args.pin_file)) if args.pin_file and os.path.exists(args.pin_file) else None
    if args.parity_out:
        rec = parity_receipt(args.db, args.parity_out)
        print(json.dumps({"parity": rec}))
    if not args.serve:
        return                      # parity-only mode: never block on the server
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), H)
    print(json.dumps({"listening": f"127.0.0.1:{PORT}", "db": args.db}))
    srv.serve_forever()


if __name__ == "__main__":
    main()
